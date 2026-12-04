# Visual design

The interface is a compact, light work surface with flat rectangular rows, dark ink, muted secondary text and restrained accents. The owner also names [pi-assistant](https://github.com/botnip/pi-assistant) as a design reference; the values below define Neul's own styling rather than copying that project's stylesheet.

## Palette

Board cards are white, but the page as a whole is not.

| Surface or ink | Color | Use |
|---|---|---|
| Canvas | `#EAECF0` | Detail pane and transcript background |
| Inset surface | `#F4F5F7` | Tool rows on the canvas |
| Raised surface | `#FFFFFF` | Cards, job tags |
| Hairline | `#D6D9DF` | Row outlines, separators, inactive tab rule |
| Primary ink | `#1A202A` | Titles, prose, commands, active tab underline |
| Secondary ink | `#5F6877` | Metadata, elapsed time, collapsed summaries |
| Activity accent | `#3A7D9B` | Background job status only, never a page-wide brand color |

## Type

Neul uses system fonts rather than bundled font files.

- Prose uses `system-ui, sans-serif`. Task titles are semibold and metadata is regular weight.
- Commands, revisions and agent IDs use `ui-monospace, monospace`.
- Start with 16px body text, 14px metadata and a 1.4 line height.

## Shape

Use these baseline values:

- 1px outlines, corner radii of about 5px and card padding of 8 to 12px.
- Narrow gaps between stacked cards, with no deep shadows.
- A selected card gets a darker outline. Its fill stays the same.
- The primary button is filled with dark ink and has white text. Other controls stay light.
- Badges are compact and slightly rounded, short of a pill shape.
- Status is a small colored dot with a label. A warning is a narrow colored edge.

## Component styling

Match relative contrast, spacing and hierarchy first, then tune exact sizes.

| Component | Visible cue | Styling rule |
|---|---|---|
| Board and detail surfaces | The board reads lighter than the adjacent gray detail pane. A hairline divides them. | Keep a continuous background within each pane. Use a divider, not a floating panel shadow. |
| Task row | A dot precedes the bold title; the project reference, role handoff, model, and last update form a quieter second line. Time sits at the far edge. | Give the title the most contrast. Keep the dot small, the timestamp muted, and the gap between the two lines smaller than the gap between cards. |
| Status group | The section name and count share one baseline. Empty sections remain simple labels. | Separate groups with extra space above the heading. Do not put the count in a large colored badge or add an empty placeholder card. |
| Blocker and overlap badges | Blockers use amber text and outline; file overlaps use a neutral outline. Neither colors the whole task. | Use color to distinguish dependency from overlap. Keep a readable label; truncate long references in the board but expose them in detail. |
| Detail tabs | Activity, Diff, and Transcript share a bottom rule. A short dark underline marks the active tab. | Use plain text tabs without segmented backgrounds. Align the underline with the active tab rather than stretching it across the panel. |
| Activity entry | The author and elapsed time precede the content in a white bordered card; Edit sits on the opposite edge. | Keep metadata smaller than the body. Separate sections inside the card with whitespace and bold subheads, not nested cards. |
| Transcript disclosure | Small triangles point right when closed and down when open. A muted vertical rule groups job details beneath the tool row. | Use compact inline disclosure controls. Put the job outcome and prompt under their parent row, not in separate full-width cards. |
| Code and references | Inline code has a light fill and fine outline; plain revision and agent references can be monospace without a box. | Reserve boxes for discrete snippets or tags. Do not decorate every technical identifier as a button. |
| Risk notice | Kernel or safety-test changes use red text and a narrow red left rule on the original gray surface. | Use an edge and explicit wording for the warning, not a large red banner. Keep routine restart information visually quieter below it. |
