# MoA Orchestrator

**MoA Orchestrator** ist ein lokaler MCP-Server für agentenbasierte Softwareentwicklung. Er koordiniert einen kostengesteuerten Claude Planner und isolierte Codex-Implementierungsworker und gibt prüfbare Patches zurück, statt den Hauptarbeitsbereich direkt zu verändern.

[中文](README.zh-CN.md) · [English](../README.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

[Schnellstart](#schnellstart) · [Funktionsweise](#funktionsweise) · [MCP-Tools](#mcp-tools) · [Dokumentation](#dokumentation) · [Konfiguration](#konfiguration) · [Fehlerbehebung](#fehlerbehebung) · [Mitwirken](#mitwirken)

---

## Warum MoA?

LLM-Agenten sind leistungsfähig, aber sichere Koordination ist schwierig. MoA macht den Ablauf lokal, nachvollziehbar und überprüfbar:

- **Claude plant nur** über die Anthropic Messages API.
- **Codex implementiert nur** in isolierten temporären git worktrees.
- **Patches sind die Grenze**: Worker liefern unified diffs und `patchRef`.
- **Menschen behalten Kontrolle**: Nur `moa.apply` mit `confirm:true` darf den Hauptarbeitsbereich ändern.
- **Runs sind beobachtbar**: Status, Logs, Diffs, Manifeste und Rollback-Daten liegen unter `.moa/`.

## Schnellstart

### Voraussetzungen

- Node.js 20+
- Git
- Codex CLI im `PATH`
- Claude-Zugangsdaten für `moa.plan` oder `moa.run`
- Codex Desktop oder ein MCP-Client mit stdio-Unterstützung

Prüfen Sie zuerst die lokalen Tools:

```powershell
node --version
git --version
cmd /c codex --version
```

### Klonen und installieren

```powershell
git clone https://github.com/wccjitou-lgtm/moa-orchestrator.git
cd moa-orchestrator
cmd /c npm install
cmd /c npm test
```

### Claude konfigurieren

Secrets werden nur aus Umgebungsvariablen gelesen. Standard ist `ANTHROPIC_API_KEY`.

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "YOUR_ANTHROPIC_KEY", "User")
```

Starten Sie Codex Desktop nach dem Setzen von Benutzer-Umgebungsvariablen neu. Desktop-Anwendungen erben normalerweise keine Variablen aus bereits geöffneten Terminals.

### In Codex Desktop registrieren

```powershell
cmd /c codex mcp add moa -- node "C:\path\to\moa-orchestrator\src\server.js"
```

Prüfen:

```powershell
cmd /c codex mcp get moa
cmd /c npm test -- test/server.test.js
```

Starten Sie Codex Desktop neu und rufen Sie `moa.health` auf.

Erwartete Antwort:

```json
{
  "ok": true,
  "dependencies": {
    "node": { "ok": true },
    "git": { "ok": true },
    "codex": { "ok": true }
  },
  "config": {
    "claudeApiKeyPresent": true
  }
}
```

### Minimaler Ablauf

1. Planen:

   ```json
   {
     "goal": "Add a small module, tests, and documentation",
     "scope": "project",
     "context": {
       "repoRoot": "C:\\path\\to\\repo",
       "contextFiles": ["src/index.js", "test/index.test.js"]
     }
   }
   ```

2. Gespeicherten Plan ausführen:

   ```json
   { "planId": "plan-...", "autoApply": false }
   ```

3. Run abfragen:

   ```json
   { "runId": "run-..." }
   ```

4. Vorschau und Anwendung:

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": false }
   ```

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": true }
   ```

## Codex Desktop Deployment-Checkliste

1. Repository klonen und `cmd /c npm install` ausführen.
2. `cmd /c npm test` ausführen; die Tests sollten vor der MCP-Registrierung bestehen.
3. `cmd /c codex --version` ausführen; bei Fehlern zuerst Codex CLI installieren oder reparieren.
4. `ANTHROPIC_API_KEY` setzen oder `MOA_CLAUDE_API_KEY_ENV` konfigurieren.
5. Codex Desktop neu starten.
6. MoA mit `cmd /c codex mcp add moa -- node "ABSOLUTE_PATH\src\server.js"` registrieren.
7. Mit `cmd /c codex mcp get moa` prüfen.
8. In Codex Desktop `moa.health` aufrufen.
9. Wenn health grün ist, `moa.plan` mit einem kleinen Ziel testen.

## Funktionsweise

```text
Codex Desktop / Controller
        |
        | MCP tool call
        v
MCP Server: moa
        |
        +--> Claude Planner
        |      - Projekt- oder Knotenplanung
        |      - begrenzter Repository-Kontext
        |      - nur JSON-Ausgabe
        |
        +--> Codex Workers
        |      - codex exec
        |      - isoliertes CODEX_HOME
        |      - temporärer detached git worktree
        |      - unified diff
        |
        +--> Patch Gate
               - Vorschau
               - git apply --3way
               - rollbackRef
```

## MCP-Tools

| Tool | Zweck |
| --- | --- |
| `moa.health` | Prüft Node, Git, Codex CLI und sichere Konfiguration. |
| `moa.plan` | Ruft Claude für Projekt- oder Knotenplanung auf. |
| `moa.implement` | Startet einen asynchronen Codex-Worker und gibt `taskId` zurück. |
| `moa.run` | Startet einen abhängigen Multi-Knoten-Run. |
| `moa.taskStatus` | Fragt eine Aufgabe oder einen gesamten Run ab. |
| `moa.apply` | Zeigt Patches an, wendet sie an oder rollt sie zurück. |
| `moa.listRuns` | Listet archivierte Runs auf. |
| `moa.retryNode` | Wiederholt einen fehlgeschlagenen Knoten ohne Neuplanung. |
| `moa.cleanup` | Entfernt verwaiste temporäre MoA-Verzeichnisse. |

## Dokumentation

- [Orchestrierungsprotokoll](../ORCHESTRATION.md)
- [Technische Spezifikation](../SPEC.md)
- [Projektvorstellung](project-introduction.html)
- [Execution-Trace-Vorstellung](project-introduction-trace.html)
- [Chinesisches README](README.zh-CN.md)
- [Englisches README](../README.md)
- [Französisches README](README.fr.md)

## Konfiguration

| Variable | Standard | Beschreibung |
| --- | --- | --- |
| `MOA_CLAUDE_API_KEY_ENV` | `ANTHROPIC_API_KEY` | Name der Variable mit dem Claude-Key. |
| `MOA_CLAUDE_BASE_URL` / `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic- oder kompatible API-Basis-URL. |
| `MOA_CLAUDE_MODEL` | `claude-opus-4-8` | Vollständiger Claude-Modellname. |
| `MOA_MAX_CLAUDE_CALLS_PER_RUN` | `2` | Claude-Aufrufbudget pro Run. |
| `MOA_MAX_PARALLEL_WORKERS` | `2` | Maximale parallele Codex-Worker. |
| `MOA_PLANNER_TIMEOUT_MS` | `600000` | Planner-Timeout. |
| `MOA_WORKER_TIMEOUT_MS` | `600000` | Worker-Timeout. |
| `MOA_MAX_PLAN_CONTEXT_BYTES` | `60000` | Kontextlimit für den Planner. |

## Fehlerbehebung

- **Claude-Zugangsdaten fehlen**: Setzen Sie die Variable aus `MOA_CLAUDE_API_KEY_ENV`.
- **Planung dauert zu lange**: Reduzieren Sie `contextFiles`, senken Sie `MOA_MAX_PLAN_CONTEXT_BYTES` oder teilen Sie das Ziel auf.
- **Worker hängt**: Nutzen Sie `moa.taskStatus` für `elapsedMs`, `lastHeartbeat` und `pid`.
- **Patch-Konflikt**: Erst mit `confirm:false` prüfen und dann die archivierten Diffs untersuchen.
- **Worktree-Reste**: Nutzen Sie `moa.cleanup`; es löscht nur MoA-Temp-Präfixe.

## Entwicklung

```powershell
cmd /c npm test
```

## Mitwirken

Beiträge sind willkommen: Planner, Worker-Lifecycle, plattformübergreifende Stabilität, Run-Visualisierung, MCP-Beispiele, Dokumentation und Übersetzungen.

Bitte lesen Sie [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) und [SECURITY.md](../SECURITY.md).

## Lizenz

MIT. Siehe [LICENSE](../LICENSE).
