namespace TDesu.FunMCP

open System
open System.Collections.Generic
open System.IO
open System.Net.Http
open System.Security.Cryptography
open System.Text.Json
open System.Text.Json.Serialization
open System.Text.RegularExpressions
open System.Threading
open TDesu.FSharp.ActivePatterns
open ModelContextProtocol
open ModelContextProtocol.Client
open ModelContextProtocol.Protocol

exception UserError of string

module internal Errors =
    let fail message = raise (UserError message)

    let isTransport (error: exn) =
        match error with
        | :? McpException
        | :? IOException
        | :? HttpRequestException
        | :? ComponentModel.Win32Exception
        | :? InvalidOperationException
        | :? TimeoutException
        | :? OperationCanceledException -> true
        | _ -> false

type internal Endpoint =
    | Stdio of command: string * args: string array * cwd: string * envFromEnv: Dictionary<string, string>
    | Http of uri: Uri * headersFromEnv: Dictionary<string, string>

type internal Grant =
    | AllTools
    | Named of Set<string>

/// What happens to a call: run it, or first have a person confirm it. Denied tools have no level.
type internal Level =
    | Allow
    | Ask

type internal Server = {
    Name: string
    Endpoint: Endpoint
    Route: string
    Grant: Grant
    AskGrant: Grant
    Deny: Set<string>
    /// Variables or headers the policy marks as secret, besides those whose names say so.
    Secret: Set<string>
    Description: string voption
}

type internal Limits = {
    Calls: int
    Deadline: TimeSpan
    ResultBytes: int
    ConnectionIdle: TimeSpan
    AskWait: TimeSpan
}

type internal Policy = {
    Servers: Map<string, Server>
    Limits: Limits
    Log: bool
    /// The policy file; absent until FunMCP is set up.
    Path: string voption
    /// The file as written, compared with what a person accepted.
    Document: JsonElement
}

[<CLIMutable>]
type RawServer = {
    Name: string
    Url: string
    Command: string
    Args: string array
    Cwd: string
    HeadersFromEnv: Dictionary<string, string>
    EnvFromEnv: Dictionary<string, string>
    Allow: string array
    Ask: string array
    Deny: string array
    Secret: string array
    Description: string
}

[<CLIMutable>]
type RawLimits = {
    Calls: Nullable<int>
    DeadlineSeconds: Nullable<int>
    UpstreamResultKiB: Nullable<int>
    ConnectionIdleSeconds: Nullable<int>
    AskSeconds: Nullable<int>
}

[<CLIMutable>]
type RawConfig = {
    Limits: RawLimits
    Log: Nullable<bool>
    Servers: RawServer array
}

module internal Catalog =

    let private options =
        JsonSerializerOptions(
            JsonSerializerDefaults.Web,
            UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
            AllowDuplicateProperties = false
        )

    let private sessionKey = RandomNumberGenerator.GetBytes(32)

    let private httpClient =
        new HttpClient(new SocketsHttpHandler(AllowAutoRedirect = false, UseCookies = false))

    let private serverName =
        Regex(@"\A[A-Za-z0-9_-]{1,64}\z", RegexOptions.CultureInvariant)

    let private toolName =
        Regex(@"\A[A-Za-z0-9_.-]{1,128}\z", RegexOptions.CultureInvariant)

    let root =
        match Environment.GetEnvironmentVariable("FUNMCP_ROOT") with
        | value when String.IsNullOrWhiteSpace(value) -> Directory.GetCurrentDirectory()
        | value -> Path.GetFullPath(value)

    /// Settings, reviewed tools and the activity log of this user.
    let home =
        match Environment.GetEnvironmentVariable("FUNMCP_HOME") with
        | value when String.IsNullOrWhiteSpace(value) ->
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".funmcp")
        | value -> Path.GetFullPath(value)

    /// What a person types to run a launcher command; the launcher says which form reaches this installation.
    let private typed (name: string) (argument: string) =
        let slash = $"`/funmcp {name}{argument}`"

        match Environment.GetEnvironmentVariable("FUNMCP_CLI") with
        | "slash" -> slash
        | null
        | "" ->
            let script = Path.Combine(root, "bin", "funmcp.mjs")
            $"{slash} or `node \"{script}\" {name}{argument}`"
        | launcher -> $"`{launcher} {name}{argument}`"

    let private setupCommand = typed "setup" ""

    let notSetUp = $"FunMCP is not set up: a person runs {setupCommand}."

    let noUpstreams =
        $"FunMCP has no upstream servers; a person adds them with {setupCommand}."

    let private parseServer directory (raw: RawServer) =
        if isNull (box raw) || isNull raw.Name || not (serverName.IsMatch(raw.Name)) then
            Errors.fail "Each upstream requires a name of 1–64 ASCII letters, digits, underscores, or hyphens."

        let invalid message =
            Errors.fail $"Upstream '{raw.Name}': {message}"

        let exact (names: string array) =
            names |> Array.forall (fun name -> not (isNull name) && toolName.IsMatch(name))

        let level key (names: string array) =
            match names with
            | [| "*" |] -> AllTools
            | names when not (isNull names) && exact names -> Named(Set.ofArray names)
            | _ -> invalid $"{key} must contain exact MCP tool names, or the single entry \"*\"."

        let grant = level "allow" raw.Allow

        let askGrant =
            if isNull raw.Ask then
                Named Set.empty
            else
                level "ask" raw.Ask

        if grant = Named Set.empty && askGrant = Named Set.empty then
            invalid "allow must contain exact MCP tool names, or the single entry \"*\"."

        let deny =
            match raw.Deny with
            | null -> Set.empty
            | names when exact names -> Set.ofArray names
            | _ -> invalid "deny must contain exact MCP tool names, not patterns."

        let secret =
            match raw.Secret with
            | null -> Set.empty
            | names when not (names |> Array.exists isNull) -> Set.ofArray names
            | _ -> invalid "secret must list variable or header names."

        let description =
            match raw.Description with
            | null -> ValueNone
            | text when
                not (String.IsNullOrWhiteSpace(text))
                && text.Length <= 160
                && not (text |> Seq.exists Char.IsControl)
                ->
                ValueSome text
            | _ -> invalid "description must be one line of 1–160 characters."

        let endpoint =
            match raw.Url, raw.Command with
            | null, command when not (String.IsNullOrWhiteSpace(command)) ->
                if not (isNull raw.HeadersFromEnv) then
                    invalid "headersFromEnv is only supported with url."

                let args = if isNull raw.Args then [||] else raw.Args

                if args |> Array.exists isNull then
                    invalid "args must contain strings."

                let cwd =
                    if isNull raw.Cwd then
                        directory
                    else
                        Path.GetFullPath(raw.Cwd, directory)

                let executable =
                    if command.Contains('/') || command.Contains('\\') then
                        Path.GetFullPath(command, cwd)
                    else
                        command

                Stdio(executable, args, cwd, raw.EnvFromEnv)
            | url, null when not (String.IsNullOrWhiteSpace(url)) ->
                if not (isNull raw.Args && isNull raw.Cwd && isNull raw.EnvFromEnv) then
                    invalid "args, cwd and envFromEnv are only supported with command."

                match Uri.TryCreate(url, UriKind.Absolute) with
                | true, uri when
                    (uri.Scheme = Uri.UriSchemeHttps
                     || (uri.Scheme = Uri.UriSchemeHttp && uri.IsLoopback))
                    && uri.UserInfo = ""
                    && uri.Fragment = ""
                    ->
                    Http(uri, raw.HeadersFromEnv)
                | _ -> invalid "url must use HTTPS or loopback HTTP, without credentials or a fragment."
            | _ -> invalid "set exactly one of command or url."

        let envRefs (items: Dictionary<string, string>) =
            if isNull items then
                [||]
            else
                items
                |> Seq.sortBy _.Key
                |> Seq.map (fun entry -> {|
                    name = entry.Key
                    source = entry.Value
                |})
                |> Seq.toArray

        let route =
            match endpoint with
            | Stdio(command, args, cwd, refs) ->
                JsonSerializer.Serialize(
                    {|
                        command = command
                        args = args
                        cwd = cwd
                        env = envRefs refs
                    |}
                )
            | Http(uri, refs) ->
                JsonSerializer.Serialize(
                    {|
                        url = uri.AbsoluteUri
                        headers = envRefs refs
                    |}
                )

        {
            Name = raw.Name
            Endpoint = endpoint
            Route = route
            Grant = grant
            AskGrant = askGrant
            Deny = deny
            Secret = secret
            Description = description
        }

    let private parseLimits (raw: RawLimits) : Limits =
        let setting name (select: RawLimits -> Nullable<int>) fallback low high =
            let value = if isNull (box raw) then Nullable() else select raw

            match ValueOption.ofNullable value with
            | ValueNone -> fallback
            | ValueSome(Between low high as set) -> set
            | ValueSome _ -> Errors.fail $"limits.{name} must be {low}–{high}."

        {
            Calls = setting "calls" _.Calls 32 1 128
            Deadline = TimeSpan.FromSeconds(float (setting "deadlineSeconds" _.DeadlineSeconds 60 1 300))
            ResultBytes = 1024 * setting "upstreamResultKiB" _.UpstreamResultKiB 512 16 2048
            ConnectionIdle =
                TimeSpan.FromSeconds(float (setting "connectionIdleSeconds" _.ConnectionIdleSeconds 300 1 3600))
            AskWait = TimeSpan.FromSeconds(float (setting "askSeconds" _.AskSeconds 120 1 600))
        }

    /// Policy without upstreams: enough for pure computation.
    let empty () : Policy = {
        Servers = Map.empty
        Limits = parseLimits Unchecked.defaultof<RawLimits>
        Log = false
        Path = ValueNone
        Document = JsonElement()
    }

    let load () : Policy =
        let explicitPath =
            match Environment.GetEnvironmentVariable("FUNMCP_CONFIG") with
            | value when String.IsNullOrWhiteSpace(value) ->
                let standard = Path.Combine(home, "policy.json")
                if File.Exists(standard) then standard else null
            | value -> value

        if isNull explicitPath then
            empty ()
        else
            try
                let path = Path.GetFullPath(explicitPath)
                use file = File.OpenRead(path)
                let raw = JsonSerializer.Deserialize<RawConfig>(file, options)
                file.Position <- 0L
                use document = JsonDocument.Parse(file)

                if isNull (box raw) || isNull raw.Servers then
                    Errors.fail "Configuration must contain a servers array."

                let directory = Path.GetDirectoryName(path)

                let servers =
                    (Map.empty, raw.Servers)
                    ||> Array.fold (fun servers item ->
                        let server = parseServer directory item

                        if Map.containsKey server.Name servers then
                            Errors.fail $"Duplicate upstream name '{server.Name}'."

                        Map.add server.Name server servers)

                ({
                    Servers = servers
                    Limits = parseLimits raw.Limits
                    Log = raw.Log.GetValueOrDefault(true)
                    Path = ValueSome path
                    Document = document.RootElement.Clone()
                }
                : Policy)
            with
            | :? IOException -> Errors.fail "Cannot open the upstream configuration. Check FUNMCP_CONFIG."
            | :? UnauthorizedAccessException -> Errors.fail "Upstream configuration is not readable."
            | :? JsonException as error -> Errors.fail $"Invalid upstream configuration at {error.Path}."
            | :? ArgumentException -> Errors.fail "Invalid path in upstream configuration."

    let id (server: Server) (tool: Tool) = $"{server.Name}/{tool.Name}"

    let revision (server: Server) (tool: Tool) =
        let data =
            JsonSerializer.SerializeToUtf8Bytes(
                {|
                    server = server.Name
                    route = server.Route
                    name = tool.Name
                    title = tool.Title
                    description = tool.Description
                    input = tool.InputSchema
                    output = tool.OutputSchema
                    annotations = tool.Annotations
                |}
            )

        let hash = HMACSHA256.HashData(sessionKey, data)
        Convert.ToHexString(hash.AsSpan(0, 16))

    let private covers (grant: Grant) (name: string) =
        match grant with
        | AllTools -> toolName.IsMatch(name)
        | Named names -> names.Contains(name)

    /// A name clients can show and a policy can list; anything else is not offered.
    let safeName (name: string) =
        not (isNull name) && toolName.IsMatch(name)

    /// The command that lets a person accept what is blocked, for this policy and this installation.
    let howToAccept (policy: Policy) =
        let comparison =
            if OperatingSystem.IsWindows() then
                StringComparison.OrdinalIgnoreCase
            else
                StringComparison.Ordinal

        let own =
            match policy.Path with
            | ValueSome path when not (String.Equals(path, Path.Combine(home, "policy.json"), comparison)) ->
                ValueSome path
            | _ -> ValueNone

        match own with
        | ValueNone -> typed "accept" ""
        | ValueSome path ->
            // The terminal form takes the file as a flag.
            match Environment.GetEnvironmentVariable("FUNMCP_CLI") with
            | "slash" -> typed "accept" $" {path}"
            | null
            | "" ->
                let script = Path.Combine(root, "bin", "funmcp.mjs")
                $"`/funmcp accept {path}` or `node \"{script}\" accept --policy \"{path}\"`"
            | _ -> typed "accept" $" --policy \"{path}\""

    /// deny wins over ask, ask over allow.
    let level (server: Server) (name: string) =
        if server.Deny.Contains(name) then ValueNone
        elif covers server.AskGrant name then ValueSome Ask
        elif covers server.Grant name then ValueSome Allow
        else ValueNone

    /// Granted only by "*": such a tool is usable once a person has reviewed it.
    let wildcardOnly (server: Server) (name: string) =
        let named grant =
            match grant with
            | Named names -> names.Contains(name)
            | AllTools -> false

        not (named server.Grant || named server.AskGrant)

    /// A tool without a read-only declaration is assumed to change state.
    let writes (tool: Tool) =
        isNull tool.Annotations || tool.Annotations.ReadOnlyHint <> Nullable true

    let resolve (servers: Map<string, Server>) (id: string) =
        let slash = id.IndexOf('/')

        if slash <= 0 then
            Error "Use the exact server/tool id from search."
        else
            let name = id.Substring(slash + 1)

            match Map.tryFind (id.Substring(0, slash)) servers with
            | Some server when (level server name).IsSome -> Ok(server, name)
            | Some _ ->
                Error
                    $"'{id}' was not called: the policy blocks it. Tell the user what is blocked instead of looking for another way."
            | None -> Error $"CATALOG_CHANGED: '{id}' is no longer available. Run search again."

    /// Words of a name, however they are joined.
    let private words =
        Regex(@"[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])", RegexOptions.CultureInvariant)

    /// Secret wherever it stands, spelled together or apart.
    let private secretPart =
        Regex(
            "token|secret|passw|passphrase|authorization|cookie|credential|api[_-]?key|private[_-]?key",
            RegexOptions.IgnoreCase ||| RegexOptions.CultureInvariant
        )

    /// Secret only as a whole word: PATH and AUTHOR are neither.
    let private secretWords = set [ "pass"; "pwd"; "pat"; "session"; "auth" ]

    /// "token_id" or "tokenScope" say which secret is meant, not what it is.
    let private identifier =
        Regex(
            @"([_-](?i:id|ids|name|names|type|url|path|scope|scopes|file|dir)|(Id|Ids|Name|Names|Type|Url|Path|Scope|Scopes|File|Dir))$",
            RegexOptions.CultureInvariant
        )

    /// Whether a variable or argument of this name holds a secret.
    let secretByName (name: string) =
        let parts = words.Split(name) |> Array.map _.ToLowerInvariant()

        (secretPart.IsMatch(name) || parts |> Array.exists secretWords.Contains)
        // A session id is what signs a request in.
        && (not (identifier.IsMatch(name)) || parts |> Array.contains "session")

    /// Further names that hold secrets in an environment, where a bare "key" is rarely just a label.
    let private environmentSecret =
        Regex(
            "(^|[_-])key([_-]|$)|private|dsn|connection[_-]?string",
            RegexOptions.IgnoreCase ||| RegexOptions.CultureInvariant
        )

    let private secretVariable (name: string) =
        secretByName name
        || (environmentSecret.IsMatch(name) && not (identifier.IsMatch(name)))

    /// A value that carries its own credentials, whatever the variable is called.
    let private selfEvident (value: string) =
        value.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("Basic ", StringComparison.OrdinalIgnoreCase)
        || (match Uri.TryCreate(value, UriKind.Absolute) with
            | true, uri -> uri.UserInfo <> "" && not uri.IsFile
            | _ -> false)

    /// The secrets the gateway hands to upstreams from its own environment; ordinary settings stay readable.
    let secrets (servers: Map<string, Server>) = [|
        for server in servers.Values do
            let references =
                match server.Endpoint with
                | Stdio(_, _, _, references) -> references
                | Http(_, references) -> references

            if not (isNull references) then
                for KeyValue(target, source) in references do
                    let value = Environment.GetEnvironmentVariable(source)

                    if
                        not (String.IsNullOrEmpty(value))
                        && (server.Secret.Contains(target)
                            || secretVariable target
                            // Setup's own names repeat the server name, which says nothing about the value.
                            || (not (source.StartsWith("FUNMCP_", StringComparison.Ordinal))
                                && secretVariable source)
                            || selfEvident value)
                    then
                        yield value
    |]

    let private environmentVariable (server: Server) (name: string) =
        if String.IsNullOrWhiteSpace(name) || name.Contains('=') || name.Contains('\u0000') then
            Errors.fail $"Upstream '{server.Name}' has an invalid environment reference."

        let value = Environment.GetEnvironmentVariable(name)

        if String.IsNullOrEmpty(value) then
            Errors.fail $"Upstream '{server.Name}' is missing an environment variable."

        value

    let connect (server: Server) (ct: CancellationToken) =
        let transport: IClientTransport =
            match server.Endpoint with
            | Stdio(command, args, cwd, fromEnv) ->
                let env = StdioClientTransportOptions.GetDefaultEnvironmentVariables()
                // Python servers build schema text from sets; random hashing would change revisions on every restart.
                env["PYTHONHASHSEED"] <- "0"

                if not (isNull fromEnv) then
                    for KeyValue(variable, source) in fromEnv do
                        env[variable] <- environmentVariable server source

                StdioClientTransport(
                    StdioClientTransportOptions(
                        Name = server.Name,
                        Command = command,
                        Arguments = args,
                        WorkingDirectory = cwd,
                        ShutdownTimeout = TimeSpan.FromSeconds(1.0),
                        InheritEnvironmentVariables = false,
                        EnvironmentVariables = env
                    )
                )
            | Http(uri, fromEnv) ->
                let headers = Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)

                if not (isNull fromEnv) then
                    for KeyValue(header, source) in fromEnv do
                        headers.Add(header, environmentVariable server source)

                HttpClientTransport(
                    HttpClientTransportOptions(
                        Name = server.Name,
                        Endpoint = uri,
                        TransportMode = HttpTransportMode.StreamableHttp,
                        AdditionalHeaders = headers
                    ),
                    httpClient
                )

        McpClient.CreateAsync(transport, cancellationToken = ct)

    /// Everything the upstream offers; callers apply the policy.
    let list (client: McpClient) (ct: CancellationToken) =
        task {
            let! listed = client.ListToolsAsync(cancellationToken = ct)
            return [| for item in listed -> item.ProtocolTool |]
        }
