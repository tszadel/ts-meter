# token-meter

Mod Claude Code qui suit en direct la consommation de tokens. Tout reste local, sans aucun accès réseau.

- **Ligne de statut** (sous le prompt) : modèle, tokens du dernier échange (input / output / cache read / cache write) et son coût, cumul de la session et coût estimé.
- **Journal JSONL** `~/.claude/token-usage.jsonl` : une ligne par réponse du modèle (sous-agents compris) avec l'horodatage, la session, le projet, le modèle, les 4 compteurs, le coût estimé et une clé de dédoublonnage.
- **`/tokens`** : résumé du jour, de la semaine (depuis lundi) et du mois, par modèle et par projet, avec les 5 sessions les plus coûteuses du mois.
- **`/tokens import`** : rattrape l'historique depuis les transcripts `~/.claude/projects/**.jsonl`, dédoublonnés par `message.id` + `requestId`. Les sessions déjà suivies en direct sont ignorées.
- **Alerte** : un toast, une fois par session, quand le cumul dépasse le seuil en tokens ou en dollars.

## Installation

Dans une session Claude Code en terminal :

```
/plugin install token-meter --marketplace tszadel/ts-meter
```

Depuis un shell : `claude plugin install token-meter --marketplace tszadel/ts-meter`. Dans l'application de bureau : + à côté du champ de saisie, Plugins, Add marketplace `tszadel/ts-meter`, puis Add plugin.

## Réglages (`/config`)

| Option | Défaut | Rôle |
| --- | --- | --- |
| `alert_tokens` | 5 000 000 | Seuil d'alerte en tokens (0 = désactivé) |
| `alert_usd` | 5 | Seuil d'alerte en $ (0 = désactivé) |
| `log_path` | vide | Autre emplacement pour le journal |

## Tarifs

Ils sont dans `config/pricing.json`, en USD par million de tokens (tarifs publics de l'API Anthropic, vérifiés le 2026-12-04). Pour les modifier sans toucher au mod, copiez ce fichier vers `~/.claude/token-usage-pricing.json` : cette copie est prioritaire.

Les coûts affichés sont des **estimations**. Sur un abonnement Pro ou Max, l'usage compris dans le forfait n'est pas facturé au token.

## Limites connues

- En direct, l'API des mods ne donne ni le `message.id` ni le `requestId` d'une réponse. La clé de dédoublonnage est donc `session + agent + tour + étape`, unique pour chaque requête.
- En direct, le fast mode n'est pas signalé : ces requêtes sont comptées au tarif standard. L'import depuis les transcripts, lui, le détecte (`usage.speed`).

Tests : `claude plugin test .` à la racine du dépôt.

Licence : Apache-2.0.
