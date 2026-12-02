# Design

<!-- impeccable:design-schema 1 -->

Durable visual record for 批量出图, derived from the shipped UI. It documents the
existing surface and the 百货 extension; it is not a wish list.

## World

A local desktop workbench: pale blue-grey ground, paper-white panels, hairline
borders, compact 12–14px copy, and a single blue gradient reserved for the
primary action and the 百货 table header. The interface is quiet so the image
grids and the batch table carry the colour. Light is the default; dark is a
first-class alternate, not an inversion filter.

## Palette

Tokens live in `frontend/styles.css` (`:root` / `html[data-theme="dark"]`).

| Role | Light | Dark |
| --- | --- | --- |
| Ground | `#eef2f7` + two soft radial washes | `#0e1420` |
| Panel | `#ffffff` | `#161e2e` |
| Panel soft | `#f6f8fb` | `#1b2436` |
| Ink | `#17233a` | `#e7edf6` |
| Muted | `#64748b` | `#8494ab` |
| Line | `#dbe3ec` | `#263349` |
| Primary | `#2e63c7` | `#5b93ef` |
| Primary gradient | `linear-gradient(135deg, #3b76d9, #5462e0)` | same roles, lighter |
| OK / warn / danger | `#1f7a4d` / `#96650f` / `#b5483c` | `#5ec98d` / `#e2b25c` / `#ef8b7f` |

百货 adds `--bh-head-from: #2f63c4` → `--bh-head-to: #4f5fd8` (white header text,
≥4.5:1) and `--bh-nano: #7c5cd6` for the Nano provider dot. No colour is used
decoratively outside these roles.

## Type

System stack: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`.
Body 14px/1.45; section titles 15–16px/750; table and controls 12–12.5px;
fine print 10.5–11.5px; numerals use `font-variant-numeric: tabular-nums` wherever
counts, prices, tokens, or progress are shown. Letter-spacing stays between 0 and
-0.02em; nothing is tracked out except the 10.5px field labels (0.02em).

## Surface and elevation

Panels: 14px radius, 1px `--line`, `--shadow` (offset + soft blur). Controls:
8–9px radius. Pills are reserved for status chips and steppers. Never stack a
wide shadow on a bordered card. The table header is the one saturated field; its
rounded top corners come from the panel's `overflow: hidden`.

## Layout

- App shell: `min(1480px, 100% - 32px)`, 20px top padding.
- Topbar: sticky, white at 88%, 10×16 padding, brand + 页面切换 tabs + credit +
  actions.
- 批量出图: 1.18fr / 0.82fr two-column workspace, collapsing to one column ≤1100.
- 百货: one card. Toolbar 10×14 in three groups (新增 / 选中行 / 状态清理), a
  40px sticky blue header, rows ≈112px, an add-row strip, a footer pinned to the
  card bottom. Panel height is `auto` with `max-height: calc(100vh - 132px)` and
  `min-height: 480px`; the table scrolls inside. Mobile drops the cap and the
  page scrolls.
- Spacing rhythm: 4/6/8/10/14/20; headings own more space above than below.

## Components

- **Buttons**: 36px tall, 13px/650; primary gradient + soft blue shadow;
  secondary tinted; ghost bordered; danger/warn tinted by role. Icon-only 36px.
- **Fields**: 38px tall, 9px radius, 1px line; focus is a 3px `--focus-ring`
  halo; placeholders use `--muted` at full opacity in 百货 (≥4.5:1).
- **Table (百货)**: fixed layout; columns 34/40/104/205/auto/285/84/80/96/88/112.
  Cells are 6×10 padded; selects 30px; prompt is a borderless-looking bordered
  textarea that grows to 112px; the reference cell lists 18px thumbs with order
  chips (`源图`, `图2`, `图3`), names, a `设为源图` text action on the non-first
  image, and a red remove ✕, then 上传 | 画廊选图 | 已用图片 | 输入 | 清空. The
  first image is the source: it names the result file and is appended last in the
  reference list.
- **Bulk settings (统一设置)**: 560px modal with a 3-column field grid (model
  spans the row) for 模型版本 / 比例 / 分辨率 / 次数; it writes only those
  four fields to every row, or to the selected rows when any are checked. The
  note under the fields states that prompts, references and statuses are
  untouched. Escape and backdrop-click close; focus is trapped and restored.
- **Row actions**: 26px icon buttons — 结果 / 重跑 / 复制 / 删除 — disabled while
  that row is being generated; 重跑 submits only that row.
- **Status**: dot + label, no pill. 待填写 (dashed dot) for empty prompts, 就绪
  (grey), 提交中/生成中 (amber, pulsing dot), 成功 (green), 失败 (red), 已取消.
  A second 10.5px line carries progress or the failure reason.
- **Stepper**: `− n +`, 30px, tabular numerals, clamps 1–50.
- **Footer**: hint, live cost/balance (turns red when over the 200-image cap),
  output path + 修改 on the left; a red caution and the primary CTA on the right.
  On narrow screens it becomes a stacked full-width block.
- **Toasts**: dark ink pill, success/error tinted; a delete toast carries an
  inline 撤销 action. It is also a live region.
- **Modals**: shared `--overlay`, 14px card, header + body, Escape and
  backdrop-click close, focus moved in and restored out, Tab trapped. The
  reference picker is a thumbnail grid; results use a 420–920px card whose
  frame keeps a 3:4 footprint while the image itself is `object-fit: contain`.

## Motion

One authored moment per state change: rows fade in on add (260ms, exponential
ease-out), the generating dot pulses at 1.4s, the toast rises 6px. Nothing else
moves on a timer. `prefers-reduced-motion` disables all of it.

## Responsive

- ≤1180: tighter table columns.
- ≤1100: the 百货 table becomes cards: checkbox, row number, status, and row
  actions form a top strip; model+version, prompt, references, then
  ratio/resolution/count; the footer stacks and the submit button is full width.
  The topbar may wrap.
- ≤760: topbar becomes brand + icon actions, then page tabs, then credit; the
  brand subtitle is hidden; the 百货 toast is fixed to the viewport.
- ≤600: cards use four columns; model and version go full width.

## Copy

Simplified Chinese, direct and operational. Controls name the action (新增1行,
统一设置, 重试失败, 开始提交, 撤销); errors name the problem and the recovery
(缺少 API Key、超过 200 张、参考图不存在、任务记录已被清理). The footer caution
states the real behaviour: only 就绪 rows are submitted; use 重试失败 for failed
or cancelled rows, and 清空成功 before re-running successful ones. The reference
cell says which image is the source. No invented numbers: prices and balances come
from the upstream or show `--`.

## Accessibility

Visible focus rings on every control (`.btn`, table, stepper, icon buttons,
refs, modal tiles). Table header cells carry `scope="col"`; row controls have
per-row aria labels (including 重跑这一行 and 把某张图设为源图). Status changes are
announced once via a polite live region on submit and job completion; the toast
is also a live region, and its 撤销 action stays keyboard reachable. Contrast:
body and placeholder text ≥4.5:1 on their surfaces in both themes; the blue
header is ≥4.5:1 with white text. All interactive controls are keyboard
reachable; modals (picker, results, bulk settings) trap focus and restore it.
