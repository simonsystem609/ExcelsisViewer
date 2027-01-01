# Set up AI OCR for ExcelsisView

The **AI OCR** button in the Text toolbar uses the Windows owner's Codex CLI.
Its page range accepts typed ranges and thumbnail selection. An empty field
selects all pages. Starting the job sends the chosen page images to Codex for
transcription using the configured account. The selected images include your
current edits. Use only pages you are allowed to share with that account.
Local printed-text recognition
starts separately during normal PDF viewing.

## Setup for the owner or their agent

Run these steps as the Windows user who opens ExcelsisView.

1. Install or locate the official Codex CLI. Run `codex --version` and
   `codex login status`. If needed, run `codex login` and let the owner finish
   the sign-in flow. The [Codex CLI setup guide](https://developers.openai.com/codex/cli/) describes installation and authentication.
2. Locate the real `codex.exe`. The desktop distribution normally exposes it
   through `Get-Command codex.exe`. A Node shim can point to the binary in its
   platform package. Use the actual executable's absolute path.
3. Create `%APPDATA%\ExcelsisView\ai-ocr.json` with that path. The file
   holds the executable location and, optionally, a model name. Codex
   manages its own sign-in.

```powershell
$cli = Get-Command codex.exe -ErrorAction Stop
$viewerData = Join-Path $env:APPDATA 'ExcelsisView'
New-Item -ItemType Directory -Path $viewerData -Force | Out-Null
@{ codexPath = $cli.Source } | ConvertTo-Json |
    Set-Content -LiteralPath (Join-Path $viewerData 'ai-ocr.json') -Encoding utf8
```

Use the Text toolbar's **AI OCR** button with a small synthetic PDF to
verify that word boxes appear. Review the transcribed words and their boxes
before editing. For an updated CLI in a different folder, repeat the path
setup. Use one configured model with visual input and structured output if
the default model is unsuitable. [Codex non-interactive CLI reference](https://developers.openai.com/codex/noninteractive)
