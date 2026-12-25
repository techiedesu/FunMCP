namespace TDesu.FunMCP

open System
open System.Text.Json
open System.Threading
open System.Threading.Tasks
open ModelContextProtocol.Protocol
open TDesu.FSharp

/// What the policy's upstreams offer right now, with the fingerprints a person would accept.
module internal Inspect =
    let private summary (tool: Tool) =
        match tool.Description with
        | null -> ""
        | text ->
            let line = (text.Split('\n')[0]).Trim()

            if line.Length <= 160 then
                line
            else
                String.truncate 160 line + "..."

    let private inspect (policy: Policy) (record: ReviewFile) (server: Server) =
        task {
            let settings =
                if Review.accepted record policy server.Name then
                    "ok"
                else
                    "unaccepted"

            use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90.0))

            try
                let! struct (lease, tools) =
                    Pool.listing server (TimeSpan.FromSeconds(30.0)) ignore timeout.Token

                do! (lease :> IAsyncDisposable).DisposeAsync()

                return
                    server.Name,
                    box {|
                        settings = settings
                        unsafe = (tools |> Array.filter (fun tool -> not (Catalog.safeName tool.Name))).Length
                        tools = [|
                            for tool in tools |> Array.filter (fun tool -> Catalog.safeName tool.Name) do
                                let flag (read: ToolAnnotations -> Nullable<bool>) =
                                    if isNull tool.Annotations then
                                        Nullable()
                                    else
                                        read tool.Annotations

                                {|
                                    name = tool.Name
                                    level =
                                        (match Catalog.level server tool.Name with
                                         | ValueSome Allow -> "allow"
                                         | ValueSome Ask -> "ask"
                                         | ValueNone -> "deny")
                                    review =
                                        (match Review.pending record server tool with
                                         | ValueSome New -> "new"
                                         | ValueSome Changed -> "changed"
                                         | ValueNone -> "ok")
                                    fingerprint = Review.fingerprint tool
                                    readOnly = flag _.ReadOnlyHint
                                    destructive = flag _.DestructiveHint
                                    summary = summary tool
                                |}
                        |]
                    |}
            with
            | UserError message ->
                return
                    server.Name,
                    box {|
                        settings = settings
                        error = message
                    |}
            | error when Errors.isTransport error ->
                let reason =
                    if timeout.IsCancellationRequested then
                        "did not answer in time"
                    else
                        "could not be reached"

                return
                    server.Name,
                    box {|
                        settings = settings
                        error = reason
                    |}
        }

    let run () =
        try
            let policy = Catalog.load ()
            let record = Review.load policy
            let found = policy.Servers.Values |> Seq.map (inspect policy record) |> Task.WhenAll
            let servers = dict (found.GetAwaiter().GetResult())
            printfn "%s" (JsonSerializer.Serialize({| servers = servers |}))
            Pool.shutdown().Wait(TimeSpan.FromSeconds(5.0)) |> ignore
            0
        with UserError message ->
            eprintfn "%s" message
            1
