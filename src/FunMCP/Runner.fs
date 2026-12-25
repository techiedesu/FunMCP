namespace TDesu.FunMCP

open System
open System.Collections.Generic
open System.Diagnostics
open System.Globalization
open System.IO
open System.Security.Cryptography
open System.Text
open System.Text.Encodings.Web
open System.Text.Json
open System.Text.RegularExpressions
open System.Threading
open System.Threading.Tasks
open TDesu.FSharp
open TDesu.FSharp.ActivePatterns
open TDesu.FSharp.Collections
open TDesu.FSharp.IO
open ModelContextProtocol
open ModelContextProtocol.Protocol

type internal GuestLanguage =
    | JavaScript
    | Python

/// What a person answered to the confirmation of one call.
type internal Answer =
    | Approved
    | Declined
    /// Nobody answered in time.
    | Unanswered
    /// The client has no way to ask a person.
    | Unavailable

/// Asks a person through the client that sent the script.
type internal Confirm = string -> CancellationToken -> Task<Answer>

exception private Abandoned of string

/// What this execution has sent upstream, so that a failure never hides a possible change.
[<Sealed>]
type private Ledger() =
    let sent = SortedDictionary<string, int>(StringComparer.Ordinal)
    let unknown = SortedDictionary<string, int>(StringComparer.Ordinal)
    let failed = SortedDictionary<string, int>(StringComparer.Ordinal)
    let mutable wrote = false

    let add (counts: SortedDictionary<string, int>) name =
        counts[name] <- counts.GetValueOrDefault(name) + 1

    let listing (counts: SortedDictionary<string, int>) =
        counts
        |> Seq.map (fun (KeyValue(name, count)) -> $"{name} x{count}")
        |> String.concat ", "

    member _.IsEmpty = sent.Count = 0

    member _.Sent(name, writes) =
        add sent name
        wrote <- wrote || writes

    member _.Lost(name) = add unknown name
    /// A writing tool answered with an error, which does not prove that nothing changed.
    member _.Failed(name) = add failed name

    /// What the caller must still learn even when the script swallowed the errors.
    member _.Warning =
        match
            [
                if unknown.Count > 0 then
                    $"Result unknown for {listing unknown}: the action may have happened. Check its state before repeating it."
                if failed.Count > 0 then
                    $"Reported an error: {listing failed}; it may have taken effect. Check state before repeating it."
            ]
        with
        | [] -> ValueNone
        | notes -> ValueSome(String.concat " " notes)

    member this.Report =
        let called =
            if wrote then
                $"Tools already called: {listing sent}. Do not rerun writes; only re-read."
            else
                $"Tools already called: {listing sent}."

        match this.Warning with
        | ValueSome text -> $"{called} {text}"
        | ValueNone -> called

module internal Runner =
    let private utf8 = UTF8Encoding(false)

    // The bridge is a pipe to our own worker: escaping non-ASCII would only inflate results against the limit.
    let private bridge =
        JsonSerializerOptions(Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping)

    let private maxMessageBytes = 256 * 1024
    let private maxScriptBytes = 16 * 1024
    let private available = new SemaphoreSlim(8)
    let private asking = new SemaphoreSlim(32)

    /// The script deadline counts only its own time: waiting for a person stops it.
    [<Sealed>]
    type private Clock(deadline: CancellationTokenSource, limit: TimeSpan) =
        let active = Stopwatch.StartNew()

        do deadline.CancelAfter(limit)

        member _.Pause() =
            active.Stop()
            deadline.CancelAfter(Timeout.InfiniteTimeSpan)

        member _.Resume() =
            active.Start()
            let left = limit - active.Elapsed
            deadline.CancelAfter(if left > TimeSpan.Zero then left else TimeSpan.Zero)

    /// One of the worker slots, given up while a person decides so that other scripts keep running.
    [<Sealed>]
    type private Slot() =
        let mutable held = false

        member _.Take(ct: CancellationToken) =
            task {
                do! available.WaitAsync(ct)
                held <- true
            }

        member _.Give() =
            if held then
                held <- false
                available.Release() |> ignore

    type private Execution = {
        Policy: Policy
        Review: ReviewFile
        Mask: Masker
        Ledger: Ledger
        Confirm: Confirm
        Clock: Clock
        Slot: Slot
        Changed: CancellationTokenSource
    }

    type private Target = {
        Lease: Lease
        Tool: string
        Writes: bool
        Level: Level
        /// Where a stdio upstream resolves relative paths.
        Directory: string voption
    }

    let private levelName level =
        match level with
        | ValueSome Allow -> "allow"
        | ValueSome Ask -> "ask"
        | ValueNone -> "deny"

    let private write (writer: StreamWriter) (line: string) (ct: CancellationToken) =
        task {
            do! writer.WriteLineAsync(line.AsMemory(), ct)
            do! writer.FlushAsync(ct)
        }

    let private openWorker language =
        let executable, arguments =
            match language with
            | JavaScript ->
                // oh-my-pi ships no node: its own runtime runs the worker when the launcher says so.
                let runtime =
                    match Environment.GetEnvironmentVariable("FUNMCP_JS") with
                    | value when String.IsNullOrWhiteSpace(value) -> "node"
                    | value -> value

                runtime, [| Path.Combine(Catalog.root, "sandbox", "run.mjs") |]
            | Python ->
                let host = Path.Combine(Catalog.root, "artifacts", "python", "host")

                let interpreter =
                    if OperatingSystem.IsWindows() then
                        Path.Combine(host, "Scripts", "python.exe")
                    else
                        Path.Combine(host, "bin", "python")

                if not (File.Exists(interpreter)) then
                    Errors.fail "Python WASI is not installed. Run npm run setup:python in the plugin directory."

                interpreter, [| "-I"; Path.Combine(Catalog.root, "sandbox", "run-python.py") |]

        let start =
            ProcessStartInfo(
                executable,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = utf8,
                StandardOutputEncoding = utf8
            )

        for argument in arguments do
            start.ArgumentList.Add(argument)

        start.Environment.Clear()

        for name in [ "PATH"; "SystemRoot"; "WINDIR"; "BUN_BE_BUN" ] do
            let value = Environment.GetEnvironmentVariable(name)

            if not (isNull value) then
                start.Environment[name] <- value

        try
            Process.Start(start)
        with :? ComponentModel.Win32Exception ->
            match language with
            | JavaScript ->
                Errors.fail "Cannot launch the JavaScript runtime. Install Node.js 22+ and make node available on PATH."
            | Python -> Errors.fail "Cannot launch the Python WASI host. Run npm run setup:python."

    let private prepare
        (execution: Execution)
        (revisions: Dictionary<string, string>)
        (leases: ResizeArray<Lease>)
        (ct: CancellationToken)
        =
        task {
            let policy = execution.Policy
            let allowed = Dictionary<string, Target>(StringComparer.Ordinal)

            if not (isNull revisions) && revisions.Count > 0 then
                if policy.Path.IsNone then
                    Errors.fail Catalog.notSetUp

                if revisions.Count > policy.Limits.Calls then
                    Errors.fail $"Declare at most {policy.Limits.Calls} tools per execution."

                let groups =
                    revisions
                    |> Seq.map (fun entry ->
                        if isNull entry.Value || entry.Value.Length <> 32 then
                            Errors.fail "Copy tool revisions exactly as returned by search."

                        match Catalog.resolve policy.Servers entry.Key with
                        | Ok(server, name) -> server, (entry.Key, name, entry.Value)
                        | Error message ->
                            Activity.write policy.Log entry.Key "deny" Refused
                            Errors.fail message)
                    |> Seq.groupBy (fun (server, _) -> server.Name)

                for _, requests in groups do
                    let server = fst (Seq.head requests)

                    if not (Review.accepted execution.Review policy server.Name) then
                        let ids = [ for _, (id, _, _) in requests -> id ]

                        for id in ids do
                            Activity.write
                                policy.Log
                                id
                                (levelName (Catalog.level server (id.Substring(server.Name.Length + 1))))
                                Refused

                        Errors.fail $"'{ids.Head}' was not called: {Review.unacceptedReason policy server.Name}"

                    try
                        let! struct (lease, listed) =
                            Pool.listing
                                server
                                policy.Limits.ConnectionIdle
                                (fun lease -> lease.OnToolsChanged(execution.Changed.Cancel))
                                ct

                        leases.Add(lease)
                        let byName = listed |> Seq.map (fun tool -> tool.Name, tool) |> Map.ofSeq

                        for _, (id, name, revision) in requests do
                            let current =
                                match Map.tryFind name byName with
                                | Some tool when
                                    CryptographicOperations.FixedTimeEquals(
                                        Encoding.ASCII.GetBytes(revision),
                                        Encoding.ASCII.GetBytes(Catalog.revision server tool)
                                    )
                                    ->
                                    tool
                                | _ ->
                                    Errors.fail
                                        $"CATALOG_CHANGED: '{id}' has a different revision or is unavailable. Run search again."

                            let level = Catalog.level server name

                            match Review.pending execution.Review server current with
                            | ValueSome reason ->
                                Activity.write policy.Log id (levelName level) Refused

                                let state =
                                    match reason with
                                    | New -> "is new since a person accepted"
                                    | Changed -> "has changed since a person accepted"

                                Errors.fail
                                    $"'{id}' was not called: it {state} the tools of '{server.Name}'. A person accepts it with {Catalog.howToAccept policy}; tell the user."
                            | ValueNone -> ()

                            allowed.Add(
                                id,
                                {
                                    Lease = lease
                                    Tool = name
                                    Writes = Catalog.writes current
                                    Level = level.Value
                                    Directory =
                                        match server.Endpoint with
                                        | Stdio(_, _, cwd, _) -> ValueSome cwd
                                        | Http _ -> ValueNone
                                }
                            )
                    with error when Errors.isTransport error && not ct.IsCancellationRequested ->
                        Errors.fail $"Cannot validate the catalog for upstream '{server.Name}'."

            return allowed
        }

    let private detail (result: CallToolResult) =
        let text =
            result.Content
            |> Seq.choose (function
                | :? TextContentBlock as block -> Some block.Text
                | _ -> None)
            |> String.concat " "

        if text.Length = 0 then
            "no details"
        else
            String.truncate 500 text

    let private plainKey =
        Regex(@"\A[A-Za-z_][A-Za-z0-9_-]*\z", RegexOptions.CultureInvariant)

    let private maxConfirmation = 4000

    /// Whether a character shows as itself: nothing that hides, reorders, breaks lines or passes for a space.
    let private shows (rune: Rune) =
        match Rune.GetUnicodeCategory(rune) with
        | UnicodeCategory.Control
        | UnicodeCategory.Format
        | UnicodeCategory.LineSeparator
        | UnicodeCategory.ParagraphSeparator
        | UnicodeCategory.PrivateUse
        | UnicodeCategory.OtherNotAssigned
        | UnicodeCategory.Surrogate -> false
        | UnicodeCategory.SpaceSeparator -> rune.Value = int ' '
        | _ ->
            match rune.Value with
            // Letters and marks that render as nothing.
            | 0x034F
            | 0x115F
            | 0x1160
            | 0x17B4
            | 0x17B5
            | 0x2800
            | 0x3164
            | 0xFFA0
            | Between 0xFE00 0xFE0F
            | Between 0xE0100 0xE01EF -> false
            | _ -> true

    /// A quoted string that stays on one line and cannot leave the code span it is put in.
    let private quoted (text: string) =
        let out = StringBuilder("\"")

        for rune in text.EnumerateRunes() do
            match rune.Value with
            | 0x22 -> out.Append("\\\"") |> ignore
            | 0x5C -> out.Append("\\\\") |> ignore
            | 0x0A -> out.Append("\\n") |> ignore
            | 0x0D -> out.Append("\\r") |> ignore
            | 0x09 -> out.Append("\\t") |> ignore
            | 0x60 -> out.Append("\\u0060") |> ignore
            | _ when shows rune -> out.Append(rune.ToString()) |> ignore
            | _ ->
                for unit in rune.ToString() do
                    out.Append($"\\u{int unit:X4}") |> ignore

        out.Append('"').ToString()

    /// Every argument with its full path, nothing left out; or why a person cannot be asked.
    let private describe (mask: Masker) (name: string) (args: JsonElement) =
        let slash = name.IndexOf('/')
        let lines = StringBuilder()
        let mutable hidden = false

        let line (path: string) (value: string) =
            lines.Append($"\n- `{path}` = {value}") |> ignore

        let rec walk (path: string) (key: string) (value: JsonElement) =
            match value.ValueKind with
            | JsonValueKind.Object ->
                let mutable empty = true

                for property in value.EnumerateObject() do
                    empty <- false

                    let child =
                        if not (plainKey.IsMatch(property.Name)) then
                            $"{path}[{quoted property.Name}]"
                        elif path = "" then
                            property.Name
                        else
                            $"{path}.{property.Name}"

                    walk child property.Name property.Value

                if empty && path <> "" then
                    line path "`{}`"
            | JsonValueKind.Array ->
                let mutable index = 0

                for item in value.EnumerateArray() do
                    walk $"{path}[{index}]" key item
                    index <- index + 1

                if index = 0 then
                    line path "`[]`"
            | JsonValueKind.String ->
                let text = value.GetString()

                if text <> "" && Catalog.secretByName key then
                    hidden <- true
                    line path "(hidden)"
                else
                    let masked = mask.Text(text)
                    hidden <- hidden || masked <> text
                    line path $"`{quoted masked}`"
            | _ -> line path $"`{value.GetRawText()}`"

        try
            walk "" "" args

            let note =
                if hidden then
                    "\n\nHidden values look secret. Confirm only if you know what they are."
                else
                    ""

            let listed = if lines.Length = 0 then " none" else $"\n{lines}"

            let message =
                $"Send this call?\n\n- Server: `{name.Substring(0, slash)}`\n- Tool: `{name.Substring(slash + 1)}`{note}\n\nArguments:{listed}"

            if message.Length <= maxConfirmation then
                Ok message
            else
                Error
                    $"its arguments are too long to show in full for confirmation ({message.Length} characters, the limit is {maxConfirmation}), so a person cannot check them."
        with :? InvalidOperationException ->
            Error "its arguments contain text that cannot be shown to a person."

    /// Variables as shells and clients write them.
    let private variableReference =
        Regex(@"\$\{env:(\w+)\}|\$env:(\w+)|\$\{(\w+)\}|\$(\w+)|%(\w+)%", RegexOptions.CultureInvariant)

    let private pathSeparators = [| ' '; '\t'; '\r'; '\n'; '"'; '\''; '='; '|'; ';'; ','; '<'; '>'; '('; ')' |]

    let private userHome () =
        [ "HOME"; "USERPROFILE" ]
        |> List.tryPick (fun name -> Option.ofObj (Environment.GetEnvironmentVariable(name)))
        |> Option.defaultWith (fun () -> Environment.GetFolderPath(Environment.SpecialFolder.UserProfile))

    let private expand (text: string) =
        let expanded =
            variableReference.Replace(
                text,
                fun found ->
                    let name = found.Groups |> Seq.skip 1 |> Seq.find _.Success |> _.Value

                    match Environment.GetEnvironmentVariable(name) with
                    | null when name = "HOME" || name = "USERPROFILE" -> userHome ()
                    | null -> found.Value
                    | value -> value
            )

        if expanded = "~" || expanded.StartsWith("~/") || expanded.StartsWith("~\\") then
            userHome () + expanded.Substring(1)
        else
            expanded

    /// Gateway settings are changed by a person, never through a tool. This recognises the ways a path argument
    /// is usually written, not every way to reach a file: see docs/safety.md.
    let private pointsAtSettings (policy: Policy) (directory: string voption) (args: JsonElement) =
        let slashes (value: string) = value.Replace('\\', '/').TrimEnd('/')

        let comparison =
            if OperatingSystem.IsWindows() then
                StringComparison.OrdinalIgnoreCase
            else
                StringComparison.Ordinal

        let home = slashes Catalog.home

        let policies = [
            match policy.Path with
            | ValueSome path ->
                slashes path
                slashes (Review.pathFor path)
            | ValueNone -> ()
        ]

        let files = [
            yield! policies

            for name in
                [
                    "policy.json"
                    "policy.reviewed.json"
                    "setup.json"
                    "activity.log"
                    "activity.log.1"
                ] do
                $"{home}/{name}"
        ]

        let within (path: string) =
            path.Equals(home, comparison) || path.StartsWith(home + "/", comparison)

        let settingsFile (path: string) =
            path.Equals(home, comparison)
            || files |> List.exists (fun file -> path.Equals(file, comparison))

        let resolves (candidate: string) =
            try
                let text =
                    match Uri.TryCreate(candidate, UriKind.Absolute) with
                    | true, uri when uri.IsFile && candidate.StartsWith("file:", StringComparison.OrdinalIgnoreCase) ->
                        uri.LocalPath
                    | _ -> (expand candidate).Replace('\\', '/')

                if Path.IsPathRooted(text) then
                    let full = slashes (Path.GetFullPath(text))
                    within full || settingsFile full
                else
                    match directory with
                    | ValueSome directory ->
                        let full = slashes (Path.GetFullPath(text, directory))
                        // A server working inside the directory reads ordinary words as files there.
                        settingsFile full
                        || (within full && not (within (slashes (Path.GetFullPath(directory)))))
                    | ValueNone -> false
            with
            | :? ArgumentException
            | :? NotSupportedException
            | :? IOException -> false

        let looksLikePath (token: string) =
            token.IndexOfAny([| '/'; '\\' |]) >= 0
            || token[0] = '~'
            || token[0] = '$'
            || token[0] = '%'

        let text (value: string) =
            let normalized = slashes value

            // An absolute path anywhere in a longer text, spaces and all.
            normalized.Contains(home, comparison)
            || policies |> List.exists (fun file -> normalized.Contains(file, comparison))
            || (value <> "" && resolves value)
            || value.Split(pathSeparators, StringSplitOptions.RemoveEmptyEntries)
               |> Array.exists (fun token -> looksLikePath token && resolves token)

        let rec mentions (value: JsonElement) =
            match value.ValueKind with
            | JsonValueKind.String -> text (value.GetString())
            | JsonValueKind.Object -> value.EnumerateObject() |> Seq.exists (fun property -> mentions property.Value)
            | JsonValueKind.Array -> value.EnumerateArray() |> Seq.exists mentions
            | _ -> false

        mentions args

    /// Waits for a person without spending the script's time or a worker slot.
    let private confirm (execution: Execution) (name: string) (message: string) (ct: CancellationToken) =
        task {
            if not (asking.Wait(0)) then
                Errors.fail $"'{name}' was not called: too many calls are already waiting for a person."

            try
                execution.Clock.Pause()
                execution.Slot.Give()
                use window = CancellationTokenSource.CreateLinkedTokenSource(ct)
                window.CancelAfter(execution.Policy.Limits.AskWait)

                let! answer =
                    task {
                        try
                            return! execution.Confirm message window.Token
                        with :? OperationCanceledException when not ct.IsCancellationRequested ->
                            return Unanswered
                    }

                execution.Clock.Resume()
                do! execution.Slot.Take(ct)
                return answer
            finally
                asking.Release() |> ignore
        }

    /// Sends one call at most once. After the send, every failure says whether the action may have happened.
    let private call
        (execution: Execution)
        (allowed: Dictionary<string, Target>)
        (name: string)
        (args: JsonElement)
        json
        (ct: CancellationToken)
        =
        task {
            let {
                    Policy = policy
                    Ledger = ledger
                    Mask = mask
                } =
                execution

            let refuse level reason =
                Activity.write policy.Log name level Refused
                Errors.fail $"'{name}' was not called: {reason}"

            if args.ValueKind <> JsonValueKind.Object then
                refuse "deny" "tool arguments must be a JSON object."

            let target =
                match Dictionary.tryGetValueV name allowed with
                | ValueSome target -> target
                | ValueNone -> refuse "deny" "it is not declared in execute.tools. Use its id and revision from search."

            let level = levelName (ValueSome target.Level)

            if pointsAtSettings policy target.Directory args then
                refuse level "its arguments point at FunMCP's own settings, which only a person changes."

            if target.Level = Ask then
                let question =
                    match describe mask name args with
                    | Ok question -> question
                    | Error reason -> refuse level reason

                let! answer = confirm execution name question ct

                match answer with
                | Approved -> ()
                | Declined -> refuse level "the person did not confirm it."
                | Unavailable ->
                    refuse level "it needs a person's confirmation and this client has no way to ask for one."
                | Unanswered ->
                    Activity.write policy.Log name level Refused

                    raise (
                        Abandoned
                            $"'{name}' was not called: nobody answered the confirmation within {int policy.Limits.AskWait.TotalSeconds} seconds. The run stopped."
                    )

            let arguments = args.Deserialize<Dictionary<string, JsonElement>>()
            ct.ThrowIfCancellationRequested()

            if target.Lease.Client.Completion.IsCompleted then
                target.Lease.Retire()
                refuse level "the upstream connection is closed. Run execute again to reconnect."

            ledger.Sent(name, target.Writes)

            let! result =
                task {
                    try
                        return!
                            target.Lease.Client.CallToolAsync(
                                CallToolRequestParams(Name = target.Tool, Arguments = arguments),
                                ct
                            )
                    with error ->
                        ledger.Lost(name)
                        Activity.write policy.Log name level Unknown

                        // A protocol error is an answer; anything else leaves the connection in doubt.
                        if not ct.IsCancellationRequested && not (error :? McpProtocolException) then
                            target.Lease.Retire()

                        return
                            Errors.fail
                                $"Tool '{name}' was sent, but no result arrived. The action may have happened; check its state before repeating it."
                }

            let undelivered reason =
                ledger.Lost(name)
                Activity.write policy.Log name level Unknown

                Errors.fail
                    $"Tool '{name}' was called, but {reason}. The action may have happened; check its state before repeating it."

            if result.IsError = Nullable true then
                Activity.write policy.Log name level Failed
                let detail = mask.Text(detail result)

                if target.Writes then
                    ledger.Failed(name)

                    Errors.fail
                        $"Upstream tool '{name}' reported an error; it may have taken effect. Check state before repeating it. Error: {detail}"
                else
                    Errors.fail $"Upstream tool '{name}' reported an error: {detail}"

            if result.StructuredContent.HasValue then
                return struct (mask.Json(result.StructuredContent.Value), level)
            elif json then
                match result.Content.Count with
                | 1 ->
                    match result.Content[0] with
                    | :? TextContentBlock as block ->
                        try
                            use document = JsonDocument.Parse(mask.Text(block.Text))
                            return struct (mask.Json(document.RootElement.Clone()), level)
                        with :? JsonException ->
                            return undelivered "it returned text that is not valid JSON"
                    | _ -> return undelivered "it did not return a single JSON text block"
                | _ -> return undelivered "it did not return a single JSON text block"
            else
                let text = [|
                    for block in result.Content do
                        match block with
                        | :? TextContentBlock as content -> yield mask.Text(content.Text)
                        | _ -> ()
                |]

                if text.Length = 0 then
                    undelivered "it returned no JSON or text"

                return struct (JsonSerializer.SerializeToElement(text), level)
        }

    let private serve (worker: Process) language (execution: Execution) allowed (ct: CancellationToken) =
        task {
            let { Policy = policy; Ledger = ledger } = execution
            let limits = policy.Limits
            let mutable calls = 0
            let mutable completed = ValueNone

            while ValueOption.isNone completed do
                let! line = worker.StandardOutput.ReadLineAsync(ct)

                if isNull line then
                    match language with
                    | JavaScript ->
                        Errors.fail "JS worker exited before returning a result. Check the FunMCP installation."
                    | Python -> Errors.fail "Python WASI worker exited before returning a result."

                if utf8.GetByteCount(line) > maxMessageBytes then
                    Errors.fail "Worker returned an oversized protocol message."

                use doc = JsonDocument.Parse(line)
                let message = doc.RootElement

                match message.GetProperty("type").GetString() with
                | "call" ->
                    calls <- calls + 1
                    let name = message.GetProperty("name").GetString()

                    if calls > limits.Calls then
                        Errors.fail $"The script exceeded its {limits.Calls}-call budget; '{name}' was not called."

                    let args = message.GetProperty("args")
                    let json = message.GetProperty("json").GetBoolean()

                    let failure error =
                        JsonSerializer.Serialize({| ok = false; error = error |}, bridge)

                    let! reply =
                        task {
                            try
                                if language = Python && utf8.GetByteCount(args.GetRawText()) > 16 * 1024 then
                                    Errors.fail $"'{name}' was not called: tool arguments exceed 16 KiB."

                                let! struct (value, level) = call execution allowed name args json ct
                                let encoded = JsonSerializer.Serialize({| ok = true; value = value |}, bridge)

                                if utf8.GetByteCount(encoded) <= limits.ResultBytes then
                                    Activity.write policy.Log name level Done
                                    return encoded
                                else
                                    ledger.Lost(name)
                                    Activity.write policy.Log name level Unknown

                                    return
                                        failure
                                            $"Tool '{name}' was called, but its result exceeds the {limits.ResultBytes / 1024} KiB bridge limit. The action may have happened; check its state before repeating it. For reads, request a smaller page."
                            with UserError message ->
                                return failure message
                        }

                    do! write worker.StandardInput reply ct
                | "result" -> completed <- ValueSome(message.GetProperty("value").Clone())
                | "error" ->
                    let detail = message.GetProperty("error").GetString()

                    if String.IsNullOrEmpty(detail) || utf8.GetByteCount(detail) > 1024 then
                        Errors.fail "Execution worker returned an invalid or oversized diagnostic."

                    Errors.fail detail
                | _ -> Errors.fail "Invalid response from the execution worker."

            return completed.Value
        }

    let private stop (worker: Process) =
        try
            if not worker.HasExited then
                worker.Kill(entireProcessTree = true)
        with :? InvalidOperationException ->
            ()

    let private isolate language (execution: Execution) revisions (code: string) (ct: CancellationToken) =
        task {
            let leases = ResizeArray<Lease>()

            use _cleanup =
                { new IAsyncDisposable with
                    member _.DisposeAsync() =
                        ValueTask(
                            task {
                                for lease in leases do
                                    do! (lease :> IAsyncDisposable).DisposeAsync()
                            }
                        )
                }

            let! allowed = prepare execution revisions leases ct
            ct.ThrowIfCancellationRequested()
            let limits = execution.Policy.Limits
            use worker = openWorker language
            use stopOnce = Disposable.createOnce (fun () -> stop worker)
            use _stop = ct.Register(fun () -> stopOnce.Dispose())
            worker.BeginErrorReadLine()

            let request =
                JsonSerializer.Serialize(
                    {|
                        code = code
                        wallMs = int limits.Deadline.TotalMilliseconds
                        replyBytes = limits.ResultBytes
                    |},
                    bridge
                )

            do! write worker.StandardInput request ct
            let! result = serve worker language execution allowed ct
            ct.ThrowIfCancellationRequested()
            return execution.Mask.Json(result).GetRawText()
        }

    /// Runs one script. Returns its JSON and, when something may have changed unnoticed, a warning for the caller.
    let run
        language
        (policy: Policy)
        (ask: Confirm)
        (revisions: Dictionary<string, string>)
        (code: string)
        maxBytes
        (ct: CancellationToken)
        =
        task {
            if String.IsNullOrWhiteSpace(code) || utf8.GetByteCount(code) > maxScriptBytes then
                Errors.fail "Code must be a non-empty function body of at most 16 KiB."

            let limits = policy.Limits
            let ledger = Ledger()
            let mask = Masker(Catalog.secrets policy.Servers)
            use changed = new CancellationTokenSource()
            use deadline = CancellationTokenSource.CreateLinkedTokenSource(ct, changed.Token)
            let slot = Slot()

            let execution = {
                Policy = policy
                Review = Review.load policy
                Mask = mask
                Ledger = ledger
                Confirm = ask
                Clock = Clock(deadline, limits.Deadline)
                Slot = slot
                Changed = changed
            }

            let report () =
                if not ledger.IsEmpty then " " + ledger.Report
                elif isNull revisions || revisions.Count = 0 then ""
                else " No tool was called."

            try
                do! slot.Take(deadline.Token)

                try
                    let! text = isolate language execution revisions code deadline.Token

                    if utf8.GetByteCount(text) > maxBytes then
                        Errors.fail
                            $"Result exceeds maxBytes ({maxBytes}). Return fewer records or project only the requested fields."

                    return struct (text, ledger.Warning)
                finally
                    slot.Give()
            with
            // MCP answers no cancelled request: what was sent can only be recorded in the gateway's log.
            | _ when ct.IsCancellationRequested ->
                if not ledger.IsEmpty then
                    eprintfn "FunMCP: an execution was cancelled. %s" ledger.Report

                return raise (OperationCanceledException(ct))
            | Abandoned message -> return Errors.fail (message + report ())
            | error when deadline.IsCancellationRequested || not ledger.IsEmpty || (error :? UserError) ->
                let reason =
                    if changed.IsCancellationRequested then
                        "CATALOG_CHANGED: an upstream announced a change during execution. Run search again."
                    elif deadline.IsCancellationRequested then
                        $"Execution exceeded its {int limits.Deadline.TotalSeconds}-second deadline."
                    else
                        match error with
                        | UserError message -> mask.Text(message)
                        | _ -> $"Execution failed in the gateway ({error.GetType().Name})."

                return Errors.fail (reason + report ())
        }
