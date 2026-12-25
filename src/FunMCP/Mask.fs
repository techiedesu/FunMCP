namespace TDesu.FunMCP

open System
open System.Collections.Generic
open System.IO
open System.Text
open System.Text.Encodings.Web
open System.Text.Json
open System.Text.Json.Nodes

/// Hides the values the gateway itself handed to upstreams. A secret it never saw cannot be recognised.
type internal Masker(secrets: string seq) =
    static let replacement = "[masked]"

    /// Short values and plain settings (flags, numbers, addresses, existing paths) would only garble results.
    static let worthHiding (value: string) =
        value.Length >= 8
        && not (Double.TryParse(value) |> fst)
        && not (Boolean.TryParse(value) |> fst)
        && not (File.Exists(value) || Directory.Exists(value))
        && (match Uri.TryCreate(value, UriKind.Absolute) with
            | true, uri when uri.Scheme = Uri.UriSchemeHttp || uri.Scheme = Uri.UriSchemeHttps ->
                uri.UserInfo <> "" || uri.Query <> ""
            | _ -> true)

    static let escaped (encoder: JavaScriptEncoder) (value: string) =
        JsonEncodedText.Encode(value, encoder).ToString()

    static let forms (value: string) =
        let bytes = Encoding.UTF8.GetBytes(value)
        let base64 = Convert.ToBase64String(bytes).TrimEnd('=')

        [
            value
            escaped JavaScriptEncoder.Default value
            escaped JavaScriptEncoder.UnsafeRelaxedJsonEscaping value
            value.Replace("/", "\\/")
            Uri.EscapeDataString(value)
            base64
            base64.Replace('+', '-').Replace('/', '_')
            Convert.ToHexString(bytes)
            Convert.ToHexStringLower(bytes)
        ]

    // Longest first, so that a form containing another one is replaced as a whole.
    let needles =
        [|
            for secret in secrets do
                let parts = [
                    secret
                    match secret.IndexOf(' ') with
                    // "Bearer <token>": the token alone is as secret as the header.
                    | space when space > 0 -> secret.Substring(space + 1)
                    | _ -> ()
                ]

                for part in parts do
                    if worthHiding part then
                        yield! forms part
        |]
        |> Array.distinct
        |> Array.sortByDescending String.length

    member _.Text(value: string) =
        if needles.Length = 0 || isNull value then
            value
        else
            let mutable result = value

            for needle in needles do
                result <- result.Replace(needle, replacement, StringComparison.Ordinal)

            result

    member private this.Node(node: JsonNode) : JsonNode =
        match node with
        | :? JsonObject as item ->
            let copy = JsonObject()

            for KeyValue(name, value) in item do
                copy[this.Text(name)] <- this.Node(value)

            copy
        | :? JsonArray as items ->
            let copy = JsonArray()

            for value in items do
                copy.Add(this.Node(value))

            copy
        | :? JsonValue as value when value.GetValueKind() = JsonValueKind.String ->
            JsonValue.Create(this.Text(value.GetValue<string>()))
        | null -> null
        | other -> other.DeepClone()

    /// The same element when nothing in it needs hiding.
    member this.Json(element: JsonElement) =
        if needles.Length = 0 then
            element
        else
            let raw = element.GetRawText()

            // Any occurrence shows up in the raw text either verbatim or in one of the escaped forms.
            if
                needles
                |> Array.forall (fun needle -> not (raw.Contains(needle, StringComparison.Ordinal)))
            then
                element
            else
                let node = this.Node(JsonNode.Parse(raw))

                if isNull node then
                    element
                else
                    JsonSerializer.SerializeToElement(node)
