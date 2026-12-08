# Moch next UI — implementation spec (branch `feat/redesign-next-ui`)

Source of truth for visuals: **`docs/redesign/design-next.html`** (the interactive showcase).
Open it in a browser and pick a screen from the left index. Every screen has states and a
shareable link such as `#chat/talk` or `#models/picker`. The app must look like its counterpart
in that file.

This spec is the contract for every commit on the branch. Read it before touching a screen.

---

## 1. Non-negotiable rules

1. **Keep every existing behaviour.** Functionality, data flow, state machines, RPCs, deep links,
   error handling and accessibility stay. Only the presentation and the grouping change. If the
   showcase does not show a feature (search, retry banner, long-press menu, pull-to-refresh), keep it
   restyled in the new language.
2. **Keyboard avoidance is mandatory for every input.** Follow `app/AGENTS.md` (BUG-133) exactly:
   chat-pad composer, sheets inside a Modal, scrollable forms, top-anchored search, WebView. Do not
   remove an existing avoidance pattern; do not invent coordinate math.
3. **No new npm dependencies.** Fonts, glyphs and logos are committed assets (slice 0).
4. **i18n is complete.** Every user-visible string goes through `tr()` / `useT()` in all four
   locales (`en`, `ar`, `zh`, `fr`). Model ids, URLs, cron, bot names and user data stay untranslated.
5. **RTL is mandatory.** Use `useDir()` for row direction, text alignment, asymmetric padding and
   chevron flipping. Monospace content (ids, urls, cron, terminal) stays LTR.
6. **Theme-reactive styles.** Build `StyleSheet` factories with `useStyles(makeS)` reading the live
   `C` / `S` tokens. Never snapshot `C` at module scope.
7. **Own files only** (per slice, listed in the brief). Shared files are changed only by the slice
   that owns them.
8. **OpenCode mode** keeps hiding the Hermes-only surfaces (crew, fleet, agent, sessions,
   automations, skills, connectors, inbox) wherever they are listed.

Gates, run from `app/`:

```bash
npm run typecheck      # tsc --noEmit && tsc -p tsconfig.scripts.json --noEmit
npm run lint           # eslint .
npm run test           # protocol tests
npm run test:i18n      # every catalog complete in four locales
```

`npm run verify` is the full gate. On the machine that authored this branch three suites fail on
untouched `main` for environmental reasons and are not ours to fix: `test:relay` (no relay
`node_modules`), `test:live` and `test:slash` (no `~/.config/hermes-serve.env`).

---

## 2. Tokens — `app/src/lib/theme.ts`

The `Palette` and `Shape` interfaces keep their existing fields (values change) and gain the fields
below. Both themes fill every field.

### Palette additions

| Token | Mocheme | Relay | Use |
| --- | --- | --- | --- |
| `bgRaised` | `#211D33` | `#18262C` | sheet rows, your chat messages |
| `bgWell` | `#0F0D1C` | `#070E11` | inputs, keycaps, accordion bodies |
| `textMuted` | `#726D8E` | `#6C8084` | section labels |
| `accentText` | `#FFB770` | `#8FE9F4` | accent-coloured text on tinted surfaces |
| `accentLine` | `rgba(247,146,54,.5)` | `rgba(57,202,219,.5)` | selection outline |
| `borderStrong` | `rgba(248,239,229,.15)` | `rgba(230,250,252,.15)` | radio, tracks |
| `lav` | `#B4AEDE` | `#9FB8C6` | category colour |
| `blush` | `#FA9B6A` | `#F0A88A` | category colour |
| `cyan` | `#5CD6E6` | `#39CADB` | category colour |

### Palette value changes (Mocheme)

`bg #0C0A18` · `bgCard #181528` · `bgElev #211D33` · `bgHover #2A2540` · `inputBg #0F0D1C` ·
`text #F7F5FC` · `textDim #B4B1C4` · `textFaint #8E89A8` · `accentSoft rgba(247,146,54,.12)` ·
`border rgba(248,239,229,.08)` · `borderSoft rgba(248,239,229,.06)` ·
`userBubble #211D33` · `userText #F7F5FC`. Accent, on-accent and status colours are unchanged.
Relay gets the analogous values.

### Shape additions and changes

```
tileSize 28 · tileRadius 5 · rowMinHeight 42 · sheetRadius 18
radiusCard 12 · radiusBubble 12 · radiusBubbleTail 4 · radiusComposer 18 · radiusChip 7
sendSize 28 · assistantCard false · assistantAvatar true · trayHeader false
dashedThinking false · drawerRoundedCap false · modelChipTint true · mochiIcons true
askPlaceholder: 'Ask Mochi or enter a command…'
```

### Fonts — `FF` in `theme.ts`, loaded in `app/app/_layout.tsx`

```ts
export const FF = {
  regular: 'Inter_400Regular', medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold', bold: 'Inter_700Bold',
  mono: 'JetBrainsMono_400Regular', monoMedium: 'JetBrainsMono_500Medium',
} as const
```

`app/assets/fonts/` holds the six TTF files and both OFL licence files. Load them with
`Font.loadAsync` next to the splash-screen wait in `_layout.tsx`. Set `fontFamily` only: with named
static fonts never also set `fontWeight` (Android synthesises a second bold). `Txt` maps its
`weight` prop to the family (`400` regular, `500` medium, `600` semibold, `700` bold) and `mono` to
`FF.mono`. The existing `FONT` weights export stays for raw `Text` until those are migrated.

---

## 3. Icons and logos

### UI icons — `app/src/components/Icon.tsx`

Lucide glyphs, 1.75 stroke, rasterised to white alpha PNGs at 96 px in `app/assets/lucide/`.
`Icon` keeps its API (`name`, `size`, `color`) and its Ionicons fallback. `GLYPHS` is rebuilt from
the Lucide set, keyed by Lucide kebab names, with aliases so existing call sites keep working:

| Old name | Lucide |
| --- | --- |
| `menu` | `panel-left` |
| `close` | `x` |
| `add` | `plus` |
| `checkmark` | `check` |
| `alert-circle` | `triangle-alert` |
| `arrow-forward` | `chevron-right` |
| `refresh` | `refresh-cw` |
| `stop` | `square` |
| `mic-outline` | `mic` |
| `copy-outline` | `copy` |
| `terminal-outline` | `square-terminal` |
| `git-branch-outline` | `git-branch` |
| `flash-outline` | `zap` |
| `time-outline` | `clock` |
| `timer-outline` | `timer` |
| `chatbubble-outline` | `message-square` |
| `sparkles-outline` | `sparkles` |
| `cube-outline` | `package` |
| `settings-outline` | `settings` |
| `help-circle-outline` | `circle-help` |
| `document-text-outline` | `file-text` |
| `globe-outline` | `globe` |
| `pencil-outline` | `pencil` |
| `trash-outline` | `trash-2` |
| `people-outline` | `users` |
| `key-outline` | `key` |
| `play-outline` / `pause-outline` | `play` / `pause` |
| `chevron-up` `chevron-down` `chevron-forward` `chevron-back` | same names |

Available Lucide names (files in `app/assets/lucide/`):

```
activity archive arrow-left arrow-right-to-line arrow-up atom battery-medium bell blocks book-open
bot braces calendar camera chart-line check chevron-down chevron-left chevron-right chevron-up
chevrons-left chevrons-right circle-check circle-help circle-x clock code coffee copy cpu database
download ellipsis-vertical external-link eye file-text folder folder-open gamepad-2 gauge git-branch
globe hammer hard-drive headphones hexagon inbox info key keyboard languages layers layout-grid link
list lock message-square mic monitor moon package palette panel-left paperclip pause pencil play plug
plus power puzzle radio refresh-cw search server settings shield-check sliders-horizontal smartphone
sparkles square square-terminal star sun table tag target terminal timer trash-2 triangle-alert type
upload user users video wrench x zap
```

**One icon colour.** Every UI icon that sits in a tile uses `C.accent` on `C.accentSoft`. Inline
glyphs (chevrons, close, external link) use `C.textDim`. No per-category tints on UI icons.

### Brand logos — `app/src/components/BrandLogo.tsx`

Real logos, bare (no tile, no tint), rasterised at 72 px in `app/assets/logos/`.
`<BrandLogo id="github" size={20} />`. Ids:

```
alpinelinux anthropic cmake context7 debian deepseek deepwiki docker ffmpeg git github glm go
googlegemini imagemagick kimi linear meta mistralai modelcontextprotocol nodedotjs notion nvidia
ollama openai opencode openjdk openrouter pnpm postgresql puppeteer python qwen redis rust sentry
sqlite typescript ubuntu yarn
```

Export a `BrandId` union so a typo fails typecheck.

### Moch logo — `MochiMark`

`MochiMark` already renders `app/assets/logo.png`, the one logo. Use it, bare, wherever Moch appears
as a logo (top bar, sidebar header, hero, footer, reply portrait). Never put it in a container.

---

## 4. Component kit — `app/src/components/ui.tsx`

Existing exports keep their names and props. Their look changes to the values in the showcase:
`Card` (flat, `bgCard`, hairline, radius 12, padding 10), `Kicker` (uppercase tracked section label),
`Pill` (status tag), `PrimaryBtn` (34 high, radius 8, Inter medium 13), `GhostBtn`, `HeaderButton`
(36 round icon button), `Field` (`bgWell`, 36 min height, radius 8), `Segmented` (tabs: 30 high,
radius 8, selected = accent outline and tint), `Toggle` (40 × 24, mint when on), `SheetCard`
(radius-top 18), `SheetGrabber`, `SheetBackdrop`, `ScreenScroll`, `Divider`, `Spinner`, `Dot`, `Txt`.

New exports (additive). Sizes come from `S` and `C`, never hardcoded colours.

| Component | Props | Notes |
| --- | --- | --- |
| `SectionLabel` | `icon?: IconName`, `children`, `count?: number`, `action?: ReactNode` | 10/600 uppercase tracked `textMuted`, icon in accent, count chip, action at the end |
| `IconTile` | `name?: IconName`, `letter?: string`, `size?: 'sm' \| 'md' \| 'lg'` | 24/28/32 square, radius 5, accent-soft, accent icon |
| `Row` | `lead?`, `title`, `subtitle?`, `wrapSubtitle?`, `end?`, `chevron?`, `external?`, `selected?`, `onPress?`, `onLongPress?`, `accessibilityLabel?`, `testID?` | 42 min height, 10 gap, subtitle one line with ellipsis |
| `ListGroup` | `children` (Rows) | card with hairlines between rows |
| `DataChip` | `icon?`, `children` | mono 10, 21 high, fill background |
| `Tag` | `kind: 'green' \| 'amber' \| 'red' \| 'accent' \| 'gray'`, `children` | 18 high |
| `ValueChip` | `icon?`, `children` | 26 high, current value |
| `FilterChip` | `selected?`, `onPress?`, `icon?`, `count?`, `children` | 26 high |
| `ModelChip` | `maker: BrandId`, `children`, `onPress?` | mono 11, maker logo |
| `PillBtn` | `label`, `icon?`, `onPress?` | mono accent-text action, 28 high |
| `RoundBtn` | `icon`, `onPress?`, `filled?`, `size?`, `accessibilityLabel?` | 32 circle, accent-soft or filled |
| `ProjectCard` | `lead`, `title`, `chips?`, `subtitle?`, `menuOnPress?`, `foot` | head, optional sub, divider, foot |
| `OptionCard` | `lead`, `title`, `subtitle?`, `selected?`, `onPress`, `end?` | selectable card |
| `Accordion` | `lead`, `title`, `count`, `open`, `onToggle`, `children` | animated height, rotating chevron |
| `NestedCard` | `lead`, `title`, `subtitle?`, `end?`, `onPress?` | card inside an accordion body |
| `SheetHeader` | `title`, `sub?`, `link?: { label, icon?, onPress }` | |
| `SheetTabs` | `tabs: { key, label, icon? }[]`, `value`, `onChange` | horizontal scroll |
| `InfoRow` | `icon?`, `children` | row in an info block |
| `RadioRow` | `lead`, `title`, `subtitle?`, `meta?`, `selected?`, `onPress` | model row |
| `PlayButton` | `onPress`, `accessibilityLabel` | 30 circle |
| `IconBtn` | `name`, `onPress?`, `badge?`, `label?` | 36 round, optional red badge |
| `TopBar` | `right?: ReactNode` | logo, wordmark "Moch", right cluster |
| `SubBar` | `title`, `onBack`, `right?: ReactNode` | back arrow, centred title |
| `Hero` | `title`, `sub?: string[]`, `children?` | rings, logo, title, dotted subline |

### Motion — `MOTION` in `theme.ts`

```ts
export const MOTION = { fast: 160, menu: 220, enter: 320 } as const
export const EASE = Easing.bezier(0.22, 1, 0.36, 1)   // import Easing from react-native
```

Press is a scale to 0.97 (`fast`). Colour and surface changes transition (`fast`). Menus, sheets
and the sidebar enter in `menu` to `enter`. Screen changes use the native stack animation. Only live
indicators loop (thinking dots, running dot, terminal cursor). Respect the reduced-motion setting
the app already has (`useReduceMotion`).

---

## 5. Navigation structure

| Surface | Chrome |
| --- | --- |
| Projects (new home, `(tabs)/projects`) | `TopBar`: logo, wordmark, Inbox (badge), About me, Settings |
| Inbox, Fleet, Crew, Automations, Models, Skills, Connectors, Settings | `SubBar`: back arrow, centred title, actions |
| Chat | sidebar pill (start), tool pill group Browser + Terminal (end), composer |
| Terminal, Browser | sidebar pill (start), tool pill group (end), own content |
| Entry, onboarding steps, Bot detail | `SubBar` or none, as in the showcase |

- **Boot** (`app/app/index.tsx`): a returning user lands on `/(tabs)/projects`. First run still goes
  to `/onboarding/environment`. Notification deep links still open the chat directly.
- **Sidebar** is a workspace panel (showcase `#sidebar/main`): header (logo, "Workspace", collapse),
  project card (current project only — no duplicate Chats / Settings / Terminal buttons, and no
  "Chat as" switch: bots are Fleet profiles, not a chat identity), Chats (count,
  round plus, rows with status and rename / archive actions, long-press menu preserved), a
  collapsible Tools list (Projects, Inbox, Fleet, Crew, Automations) with a Terminal pill, and a
  bottom bar with Projects, Settings and Inbox (badge). Respect OpenCode mode (its Automations row
  stays — it maps to OpenCode's native scheduler; the drawer opens instantly from cached rows, with
  refreshes landing after the open animation).
- **Settings** sections: Appearance · Agent (Thinker, Models, Providers, Skills*, Connectors*, Linux
  environment, Embedded agent) · Automation (Fleet*, Crew*, Automations, Notifications) · Memory &
  phone (About me, Local agent only, Agent approvals, Battery exemption) · About (updates,
  diagnostics, export, version) · footer card with Setup guide and Report an issue.
  Rows are icon tile + label only. (* = hidden when OpenCode is the active thinker; Skills is NOT
  one of them — it reads the OC command registry in oc mode. Connectors stays Hermes-only.)
  Everything configurable lives here. Each row opens the screen or dialog it already uses.
  Rows are **icon tile + label only** — no subtitles, no brand logos on this screen (Lucide icons
  only) — and run taller than the kit default (54 min height) for breathing room.
- **Composer**: placeholder on top, then add, the model chip (opens the existing model picker) and
  send. While the agent works send becomes stop. Attach and voice stay reachable from the add menu.
- **Actions**: a primary action sits directly under short content as its last element, and sticks to
  the bottom only while content scrolls.
- **No label tab** under the chat tool pill group; the highlighted icon is the state.

---

## 6. Screen map

| Showcase | App files |
| --- | --- |
| `#kit/*` | `src/lib/theme.ts`, `src/components/ui.tsx`, `Icon.tsx`, `BrandLogo.tsx` |
| `#entry/*` | `app/index.tsx` |
| `#onb-env/*` `#onb-thinker/*` `#onb-providers/*` `#onb-about/*` | `app/onboarding/*.tsx` |
| `#home/*` | `app/(tabs)/projects.tsx` (new), `ProjectList.tsx` |
| `#chat/*` | `app/(tabs)/chat.tsx`, `Chat.tsx`, command sheets, `VoiceRecStrip.tsx` |
| `#sidebar/main` | `ScreenShell.tsx`, `Sidebar.tsx`, `BotsRoster.tsx`, `IdentitySwitch.tsx` |
| `#inbox/*` | `app/(tabs)/inbox.tsx` |
| `#models/*` | `app/(tabs)/agent.tsx`, `ModelPickerSheet.tsx`, `ProviderKeyForm.tsx` |
| `#terminal/*` | `app/(tabs)/terminal.tsx` |
| `#browser/*` | `app/(tabs)/browser.tsx`, `AgentBrowserHost.tsx` |
| `#fleet/*` `#crew/*` `#automations/*` | the three tab screens, `BotAvatar.tsx` |
| `#skills/*` `#connectors/*` | the two tab screens |
| `#settings/*` | `app/(tabs)/settings.tsx` |
| `#bot/*` | `app/bot.tsx` |

## 7. Slice order (one branch, ordered commits)

0. Spec and assets (this file, the showcase, fonts, glyphs, logos)
1. Foundation: tokens, fonts, `Icon`, `BrandLogo`, the kit
2. Shell: `ScreenShell` modes, workspace sidebar, Projects home, boot redirect
3. First run: entry and the four onboarding steps
4. Chat: composer, floats, transcript parts, approval card, model picker, inbox, sessions, bot detail
5. Work: Fleet, Crew, Automations
6. Tools: Models, Skills, Connectors, Terminal, Browser
7. Settings
8. Cleanup: remove dead styles and components, i18n sweep, full verify

Every commit leaves `typecheck`, `lint`, `test` and `test:i18n` green.
