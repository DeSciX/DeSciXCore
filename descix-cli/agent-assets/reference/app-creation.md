# App Creation Guide

**Status:** Implemented  
**Version:** 2.0  
**Last Updated:** January 2026

This document describes how apps and communities are created in the DeSciX platform and how the local workspace for an app is set up.

---

## 1. Core Philosophy

**"One path to an app"**

- **Apps:** `descix app init -a <name> -c <community>`, run from the app repo's root, creates the app on the platform (`create_app_for_community`, which composes the id `<community>-<short>` and guarantees the default KB) and writes it as the repo's `env.app` in one idempotent step. The PWA creates apps too; both reach the same server command. Entitlement checks run server-side either way.
- **Communities:** created by platform admins only (`descix community create` is `[ADMIN]` and writes live Polygon). A developer builds inside an existing community.
- **Development:** the CLI is the tool for the local workspace, content, and syncing to the cloud.

**Important Distinction:**

| Mode | Users | Tool | Content Management |
|------|-------|------|-------------------|
| **Drive Mode** | Non-developers | PWA only | Server-side pipeline (Drive → GCS → Pinecone) |
| **Git Mode** | Developers | CLI | Local processing (Drive pull → Git → Pinecone) |

All apps start on Drive (users create documents there). Git-mode applies when developers pull content locally and use Git for version control of text/chunks. The CLI **only supports git-mode** operations.

---

## 2. Two-Tier Template Architecture

### Why Two Tiers?

DeSciX uses a **two-tier template system** that separates content from code:

1. **Drive Templates** - Content (assets, KB docs) synced to/from Google Drive
2. **Git Scaffolds** - Code (site, microservice) that lives in Git

This separation ensures:
- Content stays editable in Drive (non-developers can update)
- Code stays version-controlled in Git
- Clear deployment paths for each type
- No code in Drive, no content in Git scaffolds

### Drive Templates

**Location:** Google Drive, owned by the platform. The CLI ships its own copy of the template
layout under `templates/drive/`; the platform's Drive folder IDs are server-side config, not
something the CLI or a developer needs to touch.

**Community Template:**
```
templates/drive/community/
├── community_assets/
│   ├── icon.png                    # Community icon (512x512)
│   └── community_description.md    # Community description
└── Apps/                           # Empty, ready for apps
```

**App Template:**
```
templates/drive/app/
├── assets/
│   ├── app_description.md         # App store listing
│   ├── system_instructions.md     # AI persona instructions
│   └── icon.png                    # App icon (512x512)
└── kb/
    └── General/
        └── README.md               # KB starter doc
```

**Note:** The Drive template does NOT include `site/` or `microservice/` folders. Code scaffolds are added separately via CLI.

### Git Scaffolds

**Location:** the microservice scaffold ships inside the CLI package (`templates/scaffolds/`); the
site scaffold ships inside `@descix/app-sdk` and is exported as `SITE_SCAFFOLD_DIR` from
`@descix/app-sdk/scaffold`, so no caller re-derives the path. `descix microservice init` /
`descix site init` copy these for you — you do not need to locate them yourself.

**Site Scaffold:**
```
descix-app-sdk/scaffold/site/
├── index.html        # Entry point
├── styles.css        # Basic styling
├── app.js            # Client-side JavaScript
├── DeSciXAppSDK.js   # The DeSciX bridge — GENERATED, do not hand-edit
└── README.md         # Usage instructions
```

`DeSciXAppSDK.js` ships IN the scaffold; it is not something you add afterwards. It is
generated from `descix-app-sdk/templates/DeSciXAppSDK.template.js` (which inlines
`descix-app-sdk/src/util/bridgeResolver.js`, the one owner of frame-level detection) and a
`--check` drift gate keeps the copies identical. Patch the template and regenerate — never
the copy.

**Microservice Scaffold:**
```
templates/scaffolds/microservice/
├── app.js                      # Entry point — binds the server, mounts the router
├── package.json
├── Dockerfile
├── app.yaml
├── manifest.json
├── defaults-config.json        # Layered config: committed defaults
├── defaults-config-dev.json
├── setup-schema.json
├── SERVICE_README_sdk.md
├── scripts/
│   └── register.js             # Registers the service MANIFEST (commands) for discovery
├── services/
│   ├── utils.js                # Config bootstrap over @descix/cloud-core — read first
│   ├── apiFront.js
│   ├── mcpClient.js
│   └── commandHandlers/
└── templates/
    └── SERVICE_README_TEMPLATE.md
```

There is no `src/` directory. The entry point is `app.js` at the root and the service code
lives under `services/`. See `guides/microservice-pattern.md` for why `services/utils.js` is
the file to open first.

### Adding Scaffolds to Apps

After `descix app init` (or PWA creation), add code scaffolds via CLI:

```bash
# Add site scaffold
descix site init

# Add microservice scaffold
descix microservice init
```

---

## 3. Creation Flows

### 3.1 Community Creation

**Trigger:** User creates community via PWA  
**Backend Endpoint:** `create_community_with_app`

**Flow:**
```mermaid
sequenceDiagram
    participant PWA
    participant Backend
    participant Drive
    participant Firestore
    
    PWA->>Backend: create_community_with_app(name, token)
    Backend->>Backend: Check entitlements
    Backend->>Drive: copyFolderRecursive(COMMUNITY_TEMPLATE)
    Drive-->>Backend: new_folder_id
    Backend->>Firestore: Create Community doc
    Backend->>Firestore: Create default App doc
    Backend-->>PWA: {community_id, app_id, folder_id}
```

**Backend Implementation:**
```javascript
// communityManagement.js
async function create_community_with_app(params) {
  // 1. Copy community template
  const communityFolderId = await copyFolderRecursive(
    DRIVE_COMMUNITY_TEMPLATE_FOLDER_ID,
    userBaseFolderId,
    params.name
  );
  
  // 2. Copy app template into community
  const appFolderId = await copyFolderRecursive(
    DRIVE_AGENT_APP_TEMPLATE_FOLDER_ID,
    communityFolderId + '/Apps',
    params.app_name
  );
  
  // 3. Create Firestore records
  await createCommunityDoc(communityId, communityFolderId);
  await createAppDoc(appId, appFolderId);
  
  return { community_id, app_id };
}
```

### 3.2 App Creation

**Trigger:** User creates app via PWA (within existing community)  
**Backend Endpoint:** `create_skeleton_app`

**Flow:**
```mermaid
sequenceDiagram
    participant PWA
    participant Backend
    participant Drive
    participant Firestore
    
    PWA->>Backend: create_skeleton_app(community_id, app_name)
    Backend->>Backend: Check entitlements + service slot
    Backend->>Drive: copyFolderRecursive(APP_TEMPLATE)
    Drive-->>Backend: new_folder_id
    Backend->>Firestore: Create App doc
    Backend-->>PWA: {app_id, folder_id}
```

---

## 4. Local Workspace

There is no PWA "workspace builder" hand-off and no hydration step. The local workspace is built by
CLI verbs, each writing one part of `.descix/workspace.json` (v3 single-app — see `workspace-config.md`). Run them
from the repo root — it becomes the workspace root:

```bash
descix config init --env prod                       # creates .descix/workspace.json, pins env.apiUrl
descix login                                        # .descix/wallet.json (add it to .gitignore yourself)
descix app init -a <name> -c <community>           # env.app + site/ microservice/ assets/ + default KB
descix app set-site -a <app_id> --static site       # what the gateway serves at /p/<app_id>
descix app set-port -a <app_id> -p 4001             # required before descix microservice init
```

`descix app init` creates `site/`, `microservice/` and `assets/` (with starter
`system_instructions.md` and `app_description.md`) under the repo root. Knowledge-base content
is whatever your corpus manifest names (`.descix/manifests/<KB>.json`); Drive content arrives via
`descix drive pull -c <community> -a <app_id>` into `kb/<KB>/` and goes back via `descix drive push`.
The CLI auto-detects the app from the directory you are standing in; `-c`/`-a` flags win over
detection.

---

## 5. Folder Structure Standards

### App Folders

| Folder | Purpose | Sync Direction |
|--------|---------|----------------|
| `assets/` | App metadata (icon, description) | Bidirectional |
| `.descix/manifests/<KB>.json` | Names the KB's git-tracked sources — REQUIRED for a KB to sync | Local, git-tracked |
| `kb/staging/` (optional) | Local files to push to Drive | Local → Drive |
| `kb/General/` (optional) | Text-converted files from Drive | Drive → Local |
| `site/` | Static site files | Local → GCS |
| `microservice/` | Service code | Local → GCS |

There is no required KB folder and no persisted chunk directory — chunking happens in memory
during `descix kb corpus sync`. A knowledge base is whatever git-tracked path(s) the corpus
manifest names; `kb/General/` is a common convention, not a requirement.

### Required Files

**`assets/` folder:**
- `icon.png` - App icon (square, PNG, 512x512 recommended)
- `app_description.md` - Markdown description for App Store
- `system_instructions.md` - AI agent persona and instructions

**`.descix/manifests/<KB>.json`:**
- Names the source path(s) that make up the KB
- `descix kb corpus sync` walks them at a git ref and publishes to Pinecone — no manifest means
  nothing to sync

---

## 6. Entitlement Checks

App creation requires appropriate entitlements:

| Resource | Entitlement Required |
|----------|---------------------|
| Community | Community Creation NFT or Subscription |
| App | Service Slot (Runner NFT/Subscription) |
| KB Storage | Included with app |
| Pinecone Vectors | Metered by plan |

The PWA and backend enforce these checks before template copying.

---

## 7. Key Backend Functions

### Template Copying

```javascript
// googleStorageService.js
async function copyFolderRecursive(sourceFolderId, destParentId, newName) {
  // Recursively copies folder structure
  // Maintains all files and subfolders
  // Returns new folder ID
}
```

### Creation Endpoints

| Endpoint | Description |
|----------|-------------|
| `create_community_with_app` | Create community + default app + token |
| `create_skeleton_app` | Create app from template in existing community |
| `create_kb_subfolder` | Add KB subfolder to existing app |

---

## 8. CLI Commands

### App Creation

```bash
descix config init --env prod                      # pin the environment first
descix login                                       # device-code sign-in
descix app init -a <name> -c <community>           # create on the platform + write env.app + default KB
```

An app created in the PWA is initialized locally with the same verb, minus `-c`:
`descix app init -a <app_id>`, from the repo root.

### Post-Creation Commands

```bash
descix kb corpus sync -a <app_id>      # chunk + sync the manifest's sources to Pinecone
descix site upload -a <app_id>         # deploy the static site
```

### Who May Enter: Invite-Only Apps and Access Grants

```bash
descix app set-invite-only true -a <app_id>                  # only app admins and granted emails may enter
descix app access grant  -a <app_id> --email <addr> [--resend]
descix app access revoke -a <app_id> (--email <addr> | --grant-id <id>)
descix app access list   -a <app_id> [--json]               # the fields the backend returns, one row per grant
descix app access me     -a <app_id> [--json]               # your own may_enter, invite_only, admin, ...
```

- `set-invite-only` takes exactly `true` or `false`; any other value is refused before anything is sent.
  On an invite-only app the app's pages stay public; installing it and reaching its records, knowledge
  base, private media and hosted-service commands are refused `403 APP_NOT_INVITED` unless the caller
  is an app admin or holds a grant.
- `grant`, `revoke` and `list` are for app admins (platform admin, community owner or manager, app
  owner, app group admin). A grant is `pending` until a signed-in user whose verified email matches
  next uses the app; it is then `active`. `grant` sends one invite email when the grant becomes
  pending, on an invite-only app only; `--resend` sends it again. If the email is refused (a rate
  limit, `INVITE_EMAIL_RATE_LIMITED`) or fails, the grant still stands: the reason is printed on
  stderr and the exit code is 0. A recorded grant never exits non-zero.
- `list` shows how each grant was made (`via`): `email`, or `invite_link` for a member who joined by
  redeeming an invite link. A link grant's `grant_id` is `invite:` and 64 hex characters, its `email`
  is `-`: a link grant shows no email, and no grant shows who made the link.
  `list` prints the fields the backend returns. `revoke` names the grant by exactly one of `--email` (an email grant) or
  `--grant-id` (any grant, as `list` shows it); both or neither is refused before anything is sent.
- These verbs need a backend with app-level invites. On an older backend `access me` is refused
  `COMMAND_NOT_FOUND`, `set-invite-only` and `grant --resend` are refused `INVALID_PARAMS` (unknown
  parameter), and grant, revoke and list are for the app owner only.
- `descix app invite` (invite links) on an invite-only app is refused `409 APP_INVITE_ONLY`, and the
  CLI prints the server's message unchanged; invite by email with `descix app access grant` instead.
- Server refusals pass through with their code: `403 APP_NOT_INVITED` / `PERMISSION_DENIED`,
  `404 APP_NOT_FOUND` / `OWNER_GRANT_NOT_FOUND`, `409 APP_INVITE_ONLY`, `503 ADMIN_ROLE_UNDETERMINED` /
  `APP_ACCESS_READ_FAILED`.

---

## 9. Summary of Verbs

| Concept | Owned by |
|---------|----------|
| Community/App creation | Platform backend (server-side; not part of the SDK you have locally) |
| Drive/GCS content operations | Platform backend, reached via `descix app init`, `descix drive pull/push` |
| Content templates (Drive) | Shipped inside the CLI package; copied by `descix app init` |
| Code scaffolds (site/microservice) | Shipped inside the CLI/app-sdk packages; copied by `descix site init` / `descix microservice init` |
| Local workspace configuration | `.descix/workspace.json`, written only by CLI verbs — see `workspace-config.md` |
