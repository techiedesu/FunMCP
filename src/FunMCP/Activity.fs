namespace TDesu.FunMCP

open System
open System.IO
open System.Text
open System.Text.Json

type internal Outcome =
    | Done
    | Failed
    | Refused
    | Unknown

/// A local record of what was asked of upstreams: no arguments, results or secrets.
module internal Activity =
    let private maxBytes = 1024L * 1024L

    let path () =
        Path.Combine(Catalog.home, "activity.log")

    /// Names come from scripts: bounded, and nothing a terminal would act on.
    let private name (text: string) (limit: int) =
        String.init (min text.Length limit) (fun index ->
            let value = text[index]

            if Char.IsAsciiLetterOrDigit(value) || value = '_' || value = '-' || value = '.' then
                string value
            else
                "?")

    /// Appends one line and keeps at most two files. Losing a line never affects the call it describes.
    let write (enabled: bool) (tool: string) (level: string) (outcome: Outcome) =
        if enabled then
            let slash = tool.IndexOf('/')

            let line =
                JsonSerializer.SerializeToUtf8Bytes(
                    {|
                        time = DateTimeOffset.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
                        server = (if slash > 0 then name (tool.Substring(0, slash)) 64 else "")
                        tool = name (if slash > 0 then tool.Substring(slash + 1) else tool) 128
                        level = level
                        outcome =
                            (match outcome with
                             | Done -> "done"
                             | Failed -> "failed"
                             | Refused -> "refused"
                             | Unknown -> "unknown")
                    |}
                )

            try
                let file = path ()
                Directory.CreateDirectory(Catalog.home) |> ignore
                let existing = FileInfo(file)

                if existing.Exists && existing.Length > maxBytes then
                    File.Move(file, file + ".1", true)

                use stream =
                    new FileStream(file, FileMode.Append, FileAccess.Write, FileShare.ReadWrite ||| FileShare.Delete)

                stream.Write(ReadOnlySpan<byte>(Array.append line "\n"B))
            with
            | :? IOException
            | :? UnauthorizedAccessException -> ()
