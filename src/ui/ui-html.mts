import { UI_HTML_STYLE, UI_HTML_BODY } from "./ui-html-markup.mts";
import { UI_HTML_SCRIPT_I18N } from "./ui-html-i18n.mts";
import { UI_HTML_SCRIPT_CORE } from "./ui-html-script-core.mts";
import { UI_HTML_SCRIPT_ACTIONS } from "./ui-html-script-actions.mts";

export function renderHtml(csrfToken: string): string {
  const safeCsrf = csrfToken.replace(/[^a-f0-9]/gi, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ds-worker v3 — Local Control Center</title>
${UI_HTML_STYLE}
</head>
${UI_HTML_BODY}

<script>
const CSRF = "${safeCsrf}";
${UI_HTML_SCRIPT_I18N}
${UI_HTML_SCRIPT_CORE}
${UI_HTML_SCRIPT_ACTIONS}
</script>
</body>
</html>`;
}
