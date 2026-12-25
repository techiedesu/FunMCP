namespace TDesu.FunMCP

open System
open System.Buffers
open System.Collections.Generic
open System.IO
open System.Security.Cryptography
open System.Text.Json
open System.Text.RegularExpressions
open ModelContextProtocol.Protocol

/// Why a permitted tool is still blocked: a person has not seen it in this form.
type internal Unreviewed =
    | New
    | Changed

/// The settings and tool definitions a person accepted, recorded beside the policy.
[<CLIMutable>]
type ReviewFile = {
    /// A copy of the accepted policy document.
    Settings: JsonElement
    Servers: Dictionary<string, Dictionary<string, string>>
}

module internal Review =
    let private whitespace = Regex(@"\s+")

    let private normalize (text: string) =
        if isNull text then
            ""
        else
            whitespace.Replace(text, " ").Trim()

    /// Schema maps whose keys are names chosen by the server, not JSON Schema keywords.
    let private isNameMap key =
        match key with
        | "properties"
        | "patternProperties"
        | "$defs"
        | "definitions" -> true
        | _ -> false

    // Canonical form: what a model reads and sends counts; key order, titles, white space and the order of
    // set-like arrays do not.
    let rec private write (writer: Utf8JsonWriter) (names: bool) (key: string) (value: JsonElement) =
        match value.ValueKind with
        | JsonValueKind.Object ->
            writer.WriteStartObject()

            for property in
                value.EnumerateObject()
                |> Seq.sortWith (fun a b -> String.CompareOrdinal(a.Name, b.Name)) do
                if
                    names
                    || property.Name <> "title"
                    || property.Value.ValueKind <> JsonValueKind.String
                then
                    writer.WritePropertyName(property.Name)
                    write writer (not names && isNameMap property.Name) property.Name property.Value

            writer.WriteEndObject()
        | JsonValueKind.Array ->
            writer.WriteStartArray()

            let items =
                match key with
                | "required"
                | "enum"
                | "type" ->
                    value.EnumerateArray()
                    |> Seq.sortWith (fun a b -> String.CompareOrdinal(a.GetRawText(), b.GetRawText()))
                | _ -> value.EnumerateArray()

            for item in items do
                write writer false "" item

            writer.WriteEndArray()
        | JsonValueKind.String when key = "description" -> writer.WriteStringValue(normalize (value.GetString()))
        | _ -> value.WriteTo(writer)

    let fingerprint (tool: Tool) =
        let buffer = ArrayBufferWriter<byte>()

        do
            use writer = new Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            writer.WriteString("name", tool.Name)
            writer.WriteString("description", normalize tool.Description)
            writer.WritePropertyName("input")
            write writer false "" tool.InputSchema

            if tool.OutputSchema.HasValue then
                writer.WritePropertyName("output")
                write writer false "" tool.OutputSchema.Value

            if not (isNull tool.Annotations) then
                let flag (name: string) (value: Nullable<bool>) =
                    if value.HasValue then
                        writer.WriteBoolean(name, value.Value)

                flag "readOnly" tool.Annotations.ReadOnlyHint
                flag "destructive" tool.Annotations.DestructiveHint
                flag "idempotent" tool.Annotations.IdempotentHint
                flag "openWorld" tool.Annotations.OpenWorldHint

            writer.WriteEndObject()

        Convert.ToHexString(SHA256.HashData(buffer.WrittenSpan).AsSpan(0, 16))

    let pathFor (policy: string) =
        Path.ChangeExtension(policy, ".reviewed.json")

    let private options =
        JsonSerializerOptions(JsonSerializerDefaults.Web, AllowDuplicateProperties = false)

    /// A missing or unreadable record accepts nothing, so every upstream stays blocked.
    let load (policy: Policy) =
        let nothing = {
            Settings = JsonElement()
            Servers = Dictionary<string, Dictionary<string, string>>()
        }

        match policy.Path with
        | ValueNone -> nothing
        | ValueSome path ->
            try
                use file = File.OpenRead(pathFor path)
                let record = JsonSerializer.Deserialize<ReviewFile>(file, options)

                if isNull (box record) || isNull record.Servers then
                    nothing
                else
                    record
            with
            | :? IOException
            | :? UnauthorizedAccessException
            | :? JsonException -> nothing

    let private property (name: string) (element: JsonElement) =
        if element.ValueKind <> JsonValueKind.Object then
            ValueNone
        else
            element.EnumerateObject()
            |> Seq.tryFind (fun item -> String.Equals(item.Name, name, StringComparison.OrdinalIgnoreCase))
            |> function
                | Some item -> ValueSome item.Value
                | None -> ValueNone

    let private entry (document: JsonElement) (server: string) =
        match property "servers" document with
        | ValueSome servers when servers.ValueKind = JsonValueKind.Array ->
            servers.EnumerateArray()
            |> Seq.tryFind (fun item ->
                match property "name" item with
                | ValueSome name -> name.ValueKind = JsonValueKind.String && name.GetString() = server
                | ValueNone -> false)
        | _ -> None

    /// Everything outside the server list applies to all of them.
    let private shared (document: JsonElement) =
        document.EnumerateObject()
        |> Seq.filter (fun item -> not (String.Equals(item.Name, "servers", StringComparison.OrdinalIgnoreCase)))
        |> Seq.map (fun item -> item.Name, item.Value)
        |> Map.ofSeq

    /// Whether this server is configured exactly as a person accepted it; spelling and key order do not count.
    let accepted (record: ReviewFile) (policy: Policy) (server: string) =
        record.Settings.ValueKind = JsonValueKind.Object
        && policy.Document.ValueKind = JsonValueKind.Object
        && (let before = shared record.Settings
            let now = shared policy.Document

            before.Count = now.Count
            && now
               |> Map.forall (fun name value ->
                   match before.TryFind name with
                   | Some other -> JsonElement.DeepEquals(value, other)
                   | None -> false))
        && (match entry record.Settings server, entry policy.Document server with
            | Some before, Some now -> JsonElement.DeepEquals(before, now)
            | _ -> false)

    let unacceptedReason (policy: Policy) (server: string) =
        $"the settings of '{server}' are not the ones a person accepted; a person accepts them with {Catalog.howToAccept policy}."

    /// Why this definition is blocked, if it is. The fingerprint of an accepted tool must still match; a tool
    /// that was never accepted passes only when the policy names it.
    let pending (record: ReviewFile) (server: Server) (tool: Tool) =
        match record.Servers.TryGetValue(server.Name) with
        | true, tools when not (isNull tools) && tools.ContainsKey(tool.Name) ->
            if tools[tool.Name] = fingerprint tool then
                ValueNone
            else
                ValueSome Changed
        | _ ->
            if Catalog.wildcardOnly server tool.Name then
                ValueSome New
            else
                ValueNone
