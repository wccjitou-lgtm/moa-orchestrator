# MoA Orchestrator

**MoA Orchestrator** est un serveur MCP local pour l'ingénierie logicielle avec agents. Il coordonne un Planner Claude à coût contrôlé et des workers Codex isolés, puis renvoie des correctifs révisables au lieu de modifier directement l'espace de travail principal.

[中文](README.zh-CN.md) · [English](../README.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

[Démarrage rapide](#démarrage-rapide) · [Fonctionnement](#fonctionnement) · [Outils MCP](#outils-mcp) · [Documentation](#documentation) · [Configuration](#configuration) · [Dépannage](#dépannage) · [Contribution](#contribution)

---

## Pourquoi MoA ?

Les agents LLM sont puissants, mais leur coordination doit être sûre et vérifiable. MoA rend le flux local, auditable et contrôlé :

- **Claude planifie seulement** via l'API Anthropic Messages.
- **Codex implémente seulement** dans des worktrees git temporaires et isolés.
- **Le correctif est la frontière** : les workers renvoient des diffs unifiés et des `patchRef`.
- **L'humain garde le contrôle** : seul `moa.apply` avec `confirm:true` peut modifier le dépôt principal.
- **Chaque exécution est observable** : états, journaux, diffs, manifests et rollback sont conservés dans `.moa/`.

## Démarrage rapide

### Prérequis

- Node.js 20+
- Git
- Codex CLI disponible dans `PATH`
- Identifiants Claude pour `moa.plan` ou `moa.run`
- Codex Desktop ou un client MCP compatible stdio

Vérifiez d'abord les outils locaux :

```powershell
node --version
git --version
cmd /c codex --version
```

### Cloner et installer

```powershell
git clone https://github.com/wccjitou-lgtm/moa-orchestrator.git
cd moa-orchestrator
cmd /c npm install
cmd /c npm test
```

### Configuration Claude

Les secrets sont lus uniquement depuis les variables d'environnement. La variable par défaut est `ANTHROPIC_API_KEY`.

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "YOUR_ANTHROPIC_KEY", "User")
```

Redémarrez Codex Desktop après avoir défini les variables d'environnement utilisateur. Les applications de bureau n'héritent généralement pas des variables d'un terminal déjà ouvert.

### Enregistrement dans Codex Desktop

```powershell
cmd /c codex mcp add moa -- node "C:\path\to\moa-orchestrator\src\server.js"
```

Vérification :

```powershell
cmd /c codex mcp get moa
cmd /c npm test -- test/server.test.js
```

Redémarrez Codex Desktop, puis appelez `moa.health`.

Réponse attendue :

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

### Flux minimal

1. Planifier :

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

2. Exécuter le plan sauvegardé :

   ```json
   { "planId": "plan-...", "autoApply": false }
   ```

3. Suivre l'exécution :

   ```json
   { "runId": "run-..." }
   ```

4. Prévisualiser puis appliquer :

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": false }
   ```

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": true }
   ```

## Checklist de déploiement Codex Desktop

1. Clonez ce dépôt et exécutez `cmd /c npm install`.
2. Exécutez `cmd /c npm test`; les tests doivent passer avant l'enregistrement MCP.
3. Exécutez `cmd /c codex --version`; en cas d'échec, installez ou réparez Codex CLI.
4. Définissez `ANTHROPIC_API_KEY` ou configurez `MOA_CLAUDE_API_KEY_ENV`.
5. Redémarrez Codex Desktop.
6. Enregistrez MoA avec `cmd /c codex mcp add moa -- node "ABSOLUTE_PATH\src\server.js"`.
7. Vérifiez avec `cmd /c codex mcp get moa`.
8. Appelez `moa.health` dans Codex Desktop.
9. Quand health est vert, testez `moa.plan` avec un petit objectif.

## Fonctionnement

```text
Codex Desktop / Contrôleur
        |
        | Appel d'outil MCP
        v
MCP Server: moa
        |
        +--> Claude Planner
        |      - planification projet ou noeud
        |      - contexte de dépôt borné
        |      - JSON uniquement
        |
        +--> Codex Workers
        |      - codex exec
        |      - CODEX_HOME isolé
        |      - worktree git temporaire
        |      - diff unifié
        |
        +--> Patch Gate
               - prévisualisation
               - git apply --3way
               - rollbackRef
```

## Outils MCP

| Outil | Rôle |
| --- | --- |
| `moa.health` | Vérifie Node, Git, Codex CLI et la configuration sûre. |
| `moa.plan` | Appelle Claude pour planifier un projet ou un noeud. |
| `moa.implement` | Lance un worker Codex asynchrone et renvoie un `taskId`. |
| `moa.run` | Lance une exécution multi-noeuds avec dépendances. |
| `moa.taskStatus` | Suit une tâche ou une exécution complète. |
| `moa.apply` | Prévisualise, applique ou annule des correctifs. |
| `moa.listRuns` | Liste les exécutions archivées. |
| `moa.retryNode` | Relance un noeud échoué sans replanifier. |
| `moa.cleanup` | Nettoie les répertoires temporaires orphelins de MoA. |

## Documentation

- [Protocole d'orchestration](../ORCHESTRATION.md)
- [Spécification technique](../SPEC.md)
- [Page de présentation](project-introduction.html)
- [Page style trace d'exécution](project-introduction-trace.html)
- [README chinois](README.zh-CN.md)
- [README anglais](../README.md)
- [README allemand](README.de.md)

## Configuration

| Variable | Défaut | Description |
| --- | --- | --- |
| `MOA_CLAUDE_API_KEY_ENV` | `ANTHROPIC_API_KEY` | Nom de la variable contenant la clé Claude. |
| `MOA_CLAUDE_BASE_URL` / `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | URL de base Anthropic ou compatible. |
| `MOA_CLAUDE_MODEL` | `claude-opus-4-8` | Nom complet du modèle Claude. |
| `MOA_MAX_CLAUDE_CALLS_PER_RUN` | `2` | Budget d'appels Claude par exécution. |
| `MOA_MAX_PARALLEL_WORKERS` | `2` | Nombre maximal de workers Codex en parallèle. |
| `MOA_PLANNER_TIMEOUT_MS` | `600000` | Timeout du planner. |
| `MOA_WORKER_TIMEOUT_MS` | `600000` | Timeout des workers. |
| `MOA_MAX_PLAN_CONTEXT_BYTES` | `60000` | Limite du contexte envoyé au planner. |

## Dépannage

- **Identifiants Claude manquants** : définissez la variable indiquée par `MOA_CLAUDE_API_KEY_ENV`.
- **Planification lente** : réduisez `contextFiles`, baissez `MOA_MAX_PLAN_CONTEXT_BYTES` ou découpez l'objectif.
- **Worker bloqué** : utilisez `moa.taskStatus` pour lire `elapsedMs`, `lastHeartbeat` et `pid`.
- **Conflit de patch** : prévisualisez avec `confirm:false`, puis inspectez les diffs archivés.
- **Worktrees restants** : utilisez `moa.cleanup`, qui ne cible que les préfixes temporaires de MoA.

## Développement

```powershell
cmd /c npm test
```

## Contribution

Les contributions sont bienvenues : planner, cycle de vie des workers, compatibilité multiplateforme, visualisation des archives, exemples MCP, documentation et traductions.

Veuillez lire [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) et [SECURITY.md](../SECURITY.md).

## Licence

MIT. Voir [LICENSE](../LICENSE).
