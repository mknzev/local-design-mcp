<div align="center">

# 🎨 Figma Console MCP — local pairing edition

**Даёт ИИ-агенту (Claude, Codex, ChatGPT) руки внутри Figma Desktop.**<br>
Читать макеты, рисовать, править токены и собирать вёрстку, которая совпадает с макетом до пикселя.

[![MCP](https://img.shields.io/badge/MCP-compatible-7c3aed)](https://modelcontextprotocol.io/)
[![Fork of](https://img.shields.io/badge/fork%20of-southleft%2Ffigma--console--mcp-0D9488)](https://github.com/southleft/figma-console-mcp)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![macOS app](https://img.shields.io/badge/macOS-desktop%20app-000?logo=apple)](#-приложение-для-macos)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

[Что нового](#-что-нового-в-форке) · [Быстрый старт](#-быстрый-старт) · [Примеры](#-примеры) · [Как это устроено](#-как-это-устроено) · [Все инструменты](docs/tools.md)

</div>

---

> [!NOTE]
> Это форк отличного [figma-console-mcp](https://github.com/southleft/figma-console-mcp) от Southleft (MIT).
> Всё, что умеет оригинал (сейчас это **v2.5.1**), — на месте: инструменты для переменных, компонентов, FigJam, Slides, Motion, импорта HTML и SVG, Code Connect, аудитов доступности и синхронизации токенов.
> Сверху добавлены безопасное локальное сопряжение, приложение для macOS и инструменты «макет → код → сверка».
> Оригинальный README лежит в [`docs/README.upstream.md`](docs/README.upstream.md).

## ✨ Что нового в форке

| | Фича | Зачем |
|---|---|---|
| 🔐 | **Локальное сопряжение** (`--local-pairing`) | Плагин подключается к серверу только по одноразовому коду. Сервер слушает лишь `127.0.0.1`, и чужой процесс на порту не перехватит ни команды, ни файл. |
| 🖥️ | **Приложение Figma MCP Desktop** | Нативное macOS-приложение: держит сервер запущенным, ставит плагин и одной кнопкой добавляет сервер в Claude Desktop, Codex или ChatGPT. |
| 🔍 | **`figma_compare_render`** | Рендерит вашу страницу в headless Chrome, попиксельно сравнивает с фреймом Figma и выдаёт список правок: «`p.amount`: font-size 28px → 32px». |
| 🎬 | **`figma_animations_to_css`** | Превращает анимации Figma Motion в готовый CSS: `@keyframes`, пружины через `linear()`, задержки с таймлайна. |
| 🧱 | **`figma_get_component_for_development_deep`** | Отдаёт всё, что нужно для вёрстки: геометрию, повороты, штрихи, constraints, SVG иконок (и SF Symbols) и выгружает картинки на диск. |
| 🛠️ | **Пачка фиксов** | Каждый инструмент прогнан вживую в Figma Desktop: цвета `lab()`/`lch()`, порядок детей в layout, понятные ошибки 429 и таймауты REST, импорт и экспорт токенов. |

## 🚀 Быстрый старт

### 1. Собрать

```bash
git clone https://github.com/mknzev/local-design-mcp.git
```

```bash
cd local-design-mcp && npm install && npm run build:local
```

### 2. Поставить плагин в Figma Desktop

**Plugins → Development → Import plugin from manifest…** и выбрать [`figma-desktop-bridge/manifest.json`](figma-desktop-bridge/manifest.json).

### 3. Подключить к своему агенту

<details open>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add figma -- node "$PWD/dist/local.js" --local-pairing
```

</details>

<details>
<summary><b>Claude Desktop / Cursor / любой MCP-клиент с JSON-конфигом</b></summary>

```json
{
  "mcpServers": {
    "figma": {
      "command": "node",
      "args": ["/абсолютный/путь/к/local-design-mcp/dist/local.js", "--local-pairing"],
      "env": {
        "FIGMA_ACCESS_TOKEN": "figd_… (необязательно, нужен для REST: комментарии, версии, библиотеки)",
        "FIGMA_PAIRING_IN_MCP": "1",
        "FIGMA_TOOLSETS": "parity,motion"
      }
    }
  }
}
```

С `FIGMA_PAIRING_IN_MCP=1` у агента появляется инструмент `figma_get_local_pairing_code`, и код для плагина можно просто попросить: «дай код для сопряжения».

</details>

<details>
<summary><b>Codex</b></summary>

```bash
codex mcp add figma -- node "$PWD/dist/local.js" --local-pairing
```

</details>

> [!IMPORTANT]
> С версии 2.0 сервер сразу показывает агенту только основные инструменты. Остальные разложены по наборам (`inspect`, `variables`, `components`, `parity`, `motion`, `assets`, `figjam`, `slides` и др.), и агент включает нужный сам через `figma_enable_toolsets`. Так в каждое сообщение уходит примерно в 6 раз меньше токенов на описания инструментов.
> Наши инструменты: `figma_compare_render` лежит в наборе `parity`, `figma_animations_to_css` — в `motion`. Чтобы они были видны сразу, задайте `FIGMA_TOOLSETS=parity,motion`. Чтобы видеть всё, как раньше, — `FIGMA_TOOLSETS=all`.

### 4. Сопрячь файл

Откройте файл в Figma, запустите плагин **Figma Desktop Bridge (Local Pairing)** и введите код. Код одноразовый и живёт 5 минут. Без `FIGMA_PAIRING_IN_MCP` сервер пишет его в stderr:

```text
Figma local pairing (valid for 5 minutes): 9223-3f9c…e1a0
```

Чтобы проверить связку без агента:

```bash
npm run pair
```

Скрипт поднимет сервер, напечатает код и сообщит имя файла, когда плагин подключится.

> [!TIP]
> Не хочется возиться с конфигами — соберите [приложение для macOS](#-приложение-для-macos), оно сделает шаги 3–4 само.

## 💬 Примеры

Это обычные фразы для агента: инструменты он выберет сам.

### Сверстать экран по макету и довести до пикселя

```text
Сверстай фрейм «Wallet / Home» (68:7199) в ./site/index.html.
Потом сравни с Figma через figma_compare_render и правь, пока todo не станет пустым.
```

Что происходит под капотом:

```mermaid
flowchart LR
    A[get_component_for_<br/>development_deep] -->|геометрия, стили,<br/>SVG, картинки| B[агент пишет<br/>HTML/CSS]
    B --> C[compare_render]
    C -->|todo не пуст| B
    C -->|todo пуст| D[✅ готово]
```

`figma_compare_render` возвращает конкретные инструкции, а не только процент расхождения:

```jsonc
{
  "meanDiff": 3.8,
  "todo": [
    "Fonts: the design uses SF Pro Display, but Chrome drew Helvetica. Fix this first — …",
    "font-size on `p.amount`: 28px → 32px.",
    "Gap: children of Figma «Actions» (HORIZONTAL auto layout, gap 10) drift 8px more per item in `.actions` — the page's gap is about 18px; set it to 10px.",
    "Missing: Figma «Row · Salary» (16,412 358×56) is not in the page — add it."
  ],
  "hotspots": [ /* тип, слой Figma, элемент, список проблем */ ]
}
```

Рядом в `outDir` лежат `figma.png`, `render.png`, `diff.png` и `side.png` (бок о бок), а `side.png` сразу прикладывается к ответу.

> Нужен Chrome, Chromium, Edge или Brave (или путь в `FIGMA_COMPARE_CHROME`). Параметр `scale: 2` помогает поймать расхождения в 1px.

### Перенести анимацию из Figma Motion в CSS

```text
Возьми анимации фрейма «Onboarding» и сделай из них CSS.
Потом проверь в моменты 0, 0.2, 0.5 и 1 секунда, что страница совпадает с Figma.
```

`figma_animations_to_css` выдаёт CSS, класс для каждого слоя и заметки о том, чего CSS выразить не может (например, Path trim или text stagger). Пружины вроде BOUNCY превращаются в `linear(…)`.

```css
@keyframes anim-card-position-0 {
  0% { translate: 0px 48px; }
  100% { translate: 0px 0px; }
}

@keyframes anim-card-opacity-1 {
  0% { opacity: 0; }
  100% { opacity: 1; }
}

.anim-card {
  animation:
    anim-card-position-0 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) 0.2s both,
    anim-card-opacity-1 0.5s linear 0s both;
}
```

`translate`, `scale` и `rotate` идут отдельными свойствами, поэтому несколько анимаций на одном слое не затирают друг другу `transform`. Затем `figma_compare_render` с `atTime: [0, 0.2, 0.5, 1]` сравнивает кадры страницы с GIF-экспортом самой Figma.

### Дизайн-система

```text
Покажи все коллекции переменных и найди цвета, которые не привязаны к токенам.
```

```text
Экспортируй переменные в Tailwind v4 и CSS-переменные в ./tokens.
```

```text
Создай набор кнопок: size (sm, md, lg) × variant (primary, ghost), всё на токенах.
```

```text
Проведи аудит доступности компонента «Button» и почини контраст.
```

### Из кода обратно в Figma

```text
Импортируй ./site/index.html в Figma как редактируемые слои и привяжи цвета к нашим токенам.
```

```text
Залей иконки из ./icons/*.svg в Figma компонентами.
```

### FigJam и Slides

```text
Нарисуй в FigJam вот эту схему:
flowchart LR
  Заявка --> Проверка --> Одобрено
  Проверка --> Отказ
```

```text
Сделай 5 слайдов по итогам квартала в фирменных цветах.
```

### Несколько файлов сразу

Сопрягите второй файл ещё одним кодом, первое подключение при этом не разрывается:

```text
Сколько файлов сейчас подключено? Перенеси цвета из «Brand» в «App».
```

## 🖥️ Приложение для macOS

**Figma MCP Desktop** — маленькое нативное приложение (SwiftUI, macOS 14+), которое:

- запускает и перезапускает сервер, показывает статус и диагностику;
- ставит свою копию плагина (**Figma MCP Desktop**) с вшитым ключом: импортируете её один раз, и коды больше вводить не нужно;
- хранит ключи и токен Figma в Keychain;
- добавляет сервер в **Claude Desktop** (аккуратно перезапуская его), **Codex** и **ChatGPT** (через OpenAI tunnel-client);

Собрать (нужны Xcode Command Line Tools):

```bash
npm run desktop:build -- ~/Desktop/figma-mcp-app
```

На выходе будут `Figma MCP Desktop.app` и zip рядом с ним. Приложение подписано ad-hoc, поэтому при первом запуске откройте его через правый клик → **Open** и перенесите в `/Applications`.

## 🧩 Как это устроено

```mermaid
flowchart LR
    Agent["🤖 Claude / Codex / ChatGPT"] <-->|MCP stdio / HTTP| Server["⚙️ figma-console-mcp<br/>(Node, localhost)"]
    Server <-->|WebSocket 127.0.0.1<br/>одноразовый код + HMAC| Plugin["🔌 Desktop Bridge<br/>плагин в Figma"]
    Plugin <-->|Plugin API| Figma["🎨 Figma Desktop"]
    Server -.->|REST, если есть токен| API["☁️ api.figma.com"]
    Server -.->|CDP| Chrome["🌐 headless Chrome<br/>(compare_render)"]
```

**Почему сопряжение безопасное**

- Сервер в режиме `--local-pairing` слушает только `127.0.0.1`.
- Код состоит из двух частей: секрет клиента и доказательство сервера. Плагин убеждается, что разговаривает с тем самым сервером, а сервер — что к нему пришёл тот, кто видел код.
- Код одноразовый и истекает через 5 минут.
- В приложении токен не передаётся по сети вообще: каждый запрос несёт одноразовое HMAC-доказательство, и любой ответ тоже должен его предъявить.

### Режимы запуска

| Флаг | Кто использует | Порт плагина |
|---|---|---|
| *(без флага)* | оригинальный режим upstream | 9223–9232, `localhost` |
| `--local-pairing` | вы руками или через MCP-конфиг | 9223–9232, только `127.0.0.1`, по коду |
| `--desktop-managed` | приложение Figma MCP Desktop | 9232, ключ из Keychain |

## 📁 Что где лежит

```text
src/local.ts                    точка входа локального сервера
src/core/compare-render.ts      figma_compare_render
src/core/compare-diagnose.ts    сопоставление слоёв Figma и DOM, todo
src/core/motion-css.ts          Figma Motion → CSS
src/core/deep-export.ts         глубокий экспорт для вёрстки
figma-desktop-bridge/           плагин для Figma
desktop/                        приложение для macOS (Swift) и его сборка
scripts/pair-local.mjs          поднять сервер и дождаться сопряжения
scripts/test-pairing.mjs        проверка протокола сопряжения
scripts/chatgpt-readonly.mjs    урезанный read-only сервер для ChatGPT
docs/                           документация upstream (инструменты, режимы, FAQ)
```

## 🧪 Разработка

```bash
npm run build:local
```

```bash
npm test
```

```bash
npm run test:pairing
```

Подробнее про все инструменты: [`docs/tools.md`](docs/tools.md). Режимы работы: [`docs/mode-comparison.md`](docs/mode-comparison.md). Если что-то не подключается: [`docs/troubleshooting.md`](docs/troubleshooting.md).

## 🙏 Благодарности

Основа проекта — [figma-console-mcp](https://github.com/southleft/figma-console-mcp) от [Southleft](https://southleft.com) и его контрибьюторов. Если проект пригодился, поддержите оригинал ⭐.

## 📄 Лицензия

[MIT](LICENSE). Копирайт оригинала сохранён.
