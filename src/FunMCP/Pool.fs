namespace TDesu.FunMCP

open System
open System.Collections.Generic
open System.Diagnostics
open System.Threading
open System.Threading.Tasks
open ModelContextProtocol.Client
open ModelContextProtocol.Protocol

[<Sealed>]
type private Connection(key: string) =
    member _.Key = key
    member val Client = Unchecked.defaultof<Task<McpClient>> with get, set
    member val Born = Stopwatch.GetTimestamp()
    member val LastUsed = Stopwatch.GetTimestamp() with get, set
    member val IdleLimit = TimeSpan.Zero with get, set
    member val Leases = 0 with get, set
    member val Retired = false with get, set

/// Shared use of a pooled connection; disposing it returns the connection to the pool.
[<Sealed>]
type internal Lease(client: McpClient, reused: bool, release: unit -> unit, retire: unit -> unit) =
    let watchers = ResizeArray<IAsyncDisposable>(1)

    member _.Client = client
    member _.Reused = reused
    /// Stops handing out this connection; it closes after its last lease.
    member _.Retire() = retire ()

    member _.OnToolsChanged(action: unit -> unit) =
        watchers.Add(
            client.RegisterNotificationHandler(
                "notifications/tools/list_changed",
                fun _ _ ->
                    action ()
                    ValueTask()
            )
        )

    interface IAsyncDisposable with
        member _.DisposeAsync() =
            ValueTask(
                task {
                    try
                        for watcher in watchers do
                            do! watcher.DisposeAsync()
                    finally
                        release ()
                }
            )

/// The only owner of upstream connections. Tool calls are never issued or repeated here.
module internal Pool =
    let private maxLifetime = TimeSpan.FromMinutes(30.0)
    let private connectTimeout = TimeSpan.FromSeconds(60.0)
    /// How long search waits for one upstream before listing the others without it.
    let private catalogWait = TimeSpan.FromSeconds(5.0)

    let private gate = obj ()
    let private usable = Dictionary<string, Connection>(StringComparer.Ordinal)
    let private live = HashSet<Connection>()
    let private closing = HashSet<Task>()
    let private stopping = new CancellationTokenSource()

    let private close (connection: Connection) =
        task {
            try
                let! client = connection.Client
                do! client.DisposeAsync()
            with _ ->
                // A failed start or an already dead process leaves nothing to close.
                ()
        }
        :> Task

    let private disposeLocked (connection: Connection) =
        if live.Remove(connection) then
            closing.RemoveWhere(fun task -> task.IsCompleted) |> ignore
            closing.Add(close connection) |> ignore

    let private retireLocked (connection: Connection) =
        connection.Retired <- true

        match usable.TryGetValue(connection.Key) with
        | true, current when obj.ReferenceEquals(current, connection) -> usable.Remove(connection.Key) |> ignore
        | _ -> ()

        if connection.Leases = 0 then
            disposeLocked connection

    let private expired (connection: Connection) =
        connection.Client.IsCompleted
        && (not connection.Client.IsCompletedSuccessfully
            || connection.Client.Result.Completion.IsCompleted
            || Stopwatch.GetElapsedTime(connection.Born) > maxLifetime
            || (connection.Leases = 0
                && Stopwatch.GetElapsedTime(connection.LastUsed) > connection.IdleLimit))

    let private sweeper =
        new Timer(
            (fun _ ->
                lock gate (fun () ->
                    for connection in Seq.toArray usable.Values do
                        if expired connection then
                            retireLocked connection)),
            null,
            TimeSpan.FromSeconds(1.0),
            TimeSpan.FromSeconds(1.0)
        )

    let private release (connection: Connection) =
        lock gate (fun () ->
            connection.Leases <- connection.Leases - 1
            connection.LastUsed <- Stopwatch.GetTimestamp()

            if connection.Retired && connection.Leases = 0 then
                disposeLocked connection)

    // Startup belongs to the pool, not to the request that triggered it: a slow server finishes for the next one.
    let private start (server: Server) (connection: Connection) =
        Task.Run<McpClient>(fun () ->
            task {
                use timeout =
                    TDesu.FSharp.Concurrency.CancellationToken.linked connectTimeout stopping.Token

                let! client = Catalog.connect server timeout.Token
                connection.LastUsed <- Stopwatch.GetTimestamp()
                return client
            })

    let private acquire (server: Server) (idle: TimeSpan) (ct: CancellationToken) =
        task {
            let key = server.Name + "\n" + server.Route

            let connection, reused =
                lock gate (fun () ->
                    let connection, reused =
                        match usable.TryGetValue(key) with
                        | true, current when not (expired current) -> current, current.Client.IsCompletedSuccessfully
                        | found, current ->
                            if found then
                                retireLocked current

                            let created = Connection(key)
                            created.Client <- start server created
                            usable[key] <- created
                            live.Add(created) |> ignore
                            created, false

                    connection.Leases <- connection.Leases + 1
                    connection.IdleLimit <- idle
                    connection, reused)

            let retire () =
                lock gate (fun () -> retireLocked connection)

            try
                let! client = connection.Client.WaitAsync(ct)
                return Lease(client, reused, (fun () -> release connection), retire)
            with error ->
                if connection.Client.IsFaulted || connection.Client.IsCanceled then
                    retire ()

                release connection
                return raise error
        }

    /// Leases a connection with its current tool list. A reused connection that cannot list is replaced once;
    /// listing changes nothing upstream, so repeating it is safe.
    let listing (server: Server) (idle: TimeSpan) (watch: Lease -> unit) (ct: CancellationToken) =
        task {
            let attempt () =
                task {
                    let! lease = acquire server idle ct

                    try
                        watch lease
                        let! tools = Catalog.list lease.Client ct
                        return Ok(struct (lease, tools))
                    with error ->
                        lease.Retire()
                        do! (lease :> IAsyncDisposable).DisposeAsync()
                        return Error(lease.Reused, error)
                }

            match! attempt () with
            | Ok leased -> return leased
            | Error(true, error) when Errors.isTransport error && not ct.IsCancellationRequested ->
                match! attempt () with
                | Ok leased -> return leased
                | Error(_, error) -> return raise error
            | Error(_, error) -> return raise error
        }

    let private connectAndList (policy: Policy) (record: ReviewFile) (ct: CancellationToken) (server: Server) =
        task {
            use timeout = TDesu.FSharp.Concurrency.CancellationToken.linked catalogWait ct

            try
                let! struct (lease, tools) =
                    listing server policy.Limits.ConnectionIdle ignore timeout.Token

                do! (lease :> IAsyncDisposable).DisposeAsync()

                let usable = ResizeArray<Server * Tool * Level>()
                let blocked = ResizeArray<string>()
                let unsafe = tools |> Array.filter (fun tool -> not (Catalog.safeName tool.Name))

                for tool in tools |> Array.filter (fun tool -> Catalog.safeName tool.Name) do
                    match Catalog.level server tool.Name with
                    | ValueSome level ->
                        match Review.pending record server tool with
                        | ValueNone -> usable.Add((server, tool, level))
                        | ValueSome _ -> blocked.Add(tool.Name)
                    | ValueNone -> ()

                let missing =
                    server.Deny
                    |> Seq.filter (fun name -> not (tools |> Array.exists (fun tool -> tool.Name = name)))
                    |> String.concat ", "

                let warnings = [
                    if blocked.Count > 0 then
                        let shown = blocked |> Seq.sort |> Seq.truncate 5 |> String.concat ", "
                        let more = if blocked.Count > 5 then ", ..." else ""

                        $"{blocked.Count} new or changed tools of '{server.Name}' are blocked until a person accepts them with {Catalog.howToAccept policy}: {shown}{more}."
                    if unsafe.Length > 0 then
                        // Their names are not repeated: they are what cannot be shown.
                        $"Upstream '{server.Name}': {unsafe.Length} tools have names outside A-Z a-z 0-9 _ . - and are unavailable."
                    if missing <> "" then
                        $"Upstream '{server.Name}': deny names tools the server does not offer: {missing}."
                ]

                return Ok(usable.ToArray(), warnings)
            with
            | UserError message -> return Error message
            | error when Errors.isTransport error && not ct.IsCancellationRequested ->
                let message =
                    if timeout.IsCancellationRequested then
                        "catalog deadline exceeded; a starting server becomes available to a later search"
                    else
                        "catalog unavailable"

                return Error $"Upstream '{server.Name}': {message}."
        }

    /// Tools of one upstream that a script may use, with their level, and what the caller should know about the rest.
    let discover (policy: Policy) (record: ReviewFile) (ct: CancellationToken) (server: Server) =
        if Review.accepted record policy server.Name then
            connectAndList policy record ct server
        else
            let warning =
                $"Upstream '{server.Name}' is blocked: {Review.unacceptedReason policy server.Name}"

            Task.FromResult(Ok(([||]: (Server * Tool * Level) array), [ warning ]))

    /// Closes every connection so that stdio children do not outlive the gateway.
    let shutdown () =
        stopping.Cancel()
        sweeper.Dispose()

        let pending =
            lock gate (fun () ->
                for connection in Seq.toArray live do
                    usable.Remove(connection.Key) |> ignore
                    disposeLocked connection

                Seq.toArray closing)

        Task.WhenAll(pending)
