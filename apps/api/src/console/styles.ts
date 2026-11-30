export const styles = `
:root {
  color-scheme: light;
  --sheet: #fdfdfd; --ink: #101115; --muted: #51545e;
  --hairline: #d8dbe3; --well: #f1f3f7; --field: #828896;
  --link-blue: #2353ed; --blue-ink: #1d42b9; --blue-wash: #eef2ff;
  --stop: #a12d28; --stop-wash: #fff2ef;
  --sans: "Avenir Next", "Apple SD Gothic Neo", "Malgun Gothic", "Helvetica Neue", sans-serif;
  --mono: "SFMono-Regular", Menlo, Consolas, "Apple SD Gothic Neo", monospace;
  --gutter: clamp(1rem, 4.6vw, 4rem);
  --content: 76rem;
}
*, *::before, *::after { box-sizing: border-box }
body {
  margin: 0; min-height: 100vh; display: flex; flex-direction: column;
  background: var(--sheet); color: var(--ink); font: 1rem/1.55 var(--sans);
}
main, .mast-inner, .footer { width: min(calc(100% - 2 * var(--gutter)), var(--content)); margin-inline: auto }
main { flex: 1 }
h1, h2, h3, p, figure { margin: 0 }
h1, h2, h3 { line-height: 1.1; letter-spacing: -.045em }
h1 { font-size: clamp(2.85rem, 6.65vw, 6.5rem); font-weight: 700; line-height: .99; letter-spacing: -.077em }
h2 { font-size: clamp(1.6rem, 2.85vw, 2.55rem); font-weight: 700 }
h3 { font-size: 1.15rem; font-weight: 700 }
a { color: var(--blue-ink); text-underline-offset: .22em }
a:hover { text-decoration-thickness: 2px }
code, .number, .figure, time, .eyebrow, .local, .footer { font-family: var(--mono) }
code { overflow-wrap: anywhere }
button, input { font: inherit }
button, summary, input[type=checkbox] { cursor: pointer }
:focus-visible { outline: 2px solid var(--link-blue); outline-offset: 4px }
.skip { position: absolute; inset: .75rem auto auto .75rem; translate: 0 -200%; z-index: 2; background: var(--sheet); padding: .75rem }
.skip:focus { translate: 0 }
.mast-inner {
  min-height: clamp(4.6rem, 8vw, 6.1rem);
  display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 1rem;
  border-bottom: 1px solid var(--hairline);
}
.mast-inner > :last-child { justify-self: end; grid-column: 3 }
.wordmark { color: var(--ink); text-decoration: none; font-size: clamp(1.35rem, 2.7vw, 2rem); font-weight: 750; letter-spacing: -.075em }
.wordmark span, .blue { color: var(--link-blue) }
.site-nav { display: flex; align-items: center; gap: clamp(.9rem, 3vw, 2.5rem); font-size: .93rem }
.site-nav a { padding: .65rem 0; color: var(--ink); text-decoration: none }
.site-nav a:hover { color: var(--blue-ink); text-decoration: underline }
.local, .eyebrow { font-size: .7rem; font-weight: 600; letter-spacing: .085em; line-height: 1.5 }
.local { color: var(--muted); text-align: right }
.signal { display: flex; align-items: center; gap: .65rem }
.signal::before { content: ""; width: .45rem; height: .45rem; flex: none; border-radius: 50%; background: var(--link-blue) }
.lede, .caption, .muted { color: var(--muted) }
.lede { font-size: clamp(1rem, 1.55vw, 1.2rem); max-width: 36ch; line-height: 1.6; margin-top: 1.25rem }
.caption { font-size: .875rem; margin: .65rem 0 }
.workspace-strip { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .75rem 1rem; padding-block: 1rem }
.workspace-strip ul { display: flex; flex-wrap: wrap; gap: .35rem; padding: 0; margin: 0; list-style: none }
.workspace-strip a { display: block; padding: .35rem .65rem; color: var(--muted); font-size: .85rem; text-decoration: none }
.workspace-strip a:hover, .workspace-strip a[aria-current] { color: var(--blue-ink); background: var(--blue-wash) }
.hero {
  display: grid; grid-template-columns: minmax(0, 1.04fr) minmax(0, 1fr);
  align-items: center; gap: clamp(1.5rem, 5vw, 4.5rem);
  padding-block: clamp(2rem, 6vw, 5rem);
}
.hero-copy h1 { margin-top: 1rem }
.hero-copy .button { margin-top: 1.75rem }
.standalone:not(.hero) { max-width: 44rem; padding-block: clamp(3rem, 9vw, 7rem) }
.standalone:not(.hero) h1 { font-size: clamp(2.4rem, 5vw, 4.5rem); margin-top: 1rem }
.standalone.hero h1 { font-size: clamp(2.6rem, 5.65vw, 5.25rem) }
.standalone.hero h1 .blue { display: block }
.standalone label[for=issued-key] { display: block; margin-top: 1.5rem }
.issued { margin: .35rem 0 1rem }
.connection-diagram {
  --diagram-rule: rgb(255 255 255 / .11);
  position: relative; display: grid; grid-template-rows: auto 1fr auto;
  gap: .25rem; min-width: 0; aspect-ratio: 1.16;
  padding: clamp(.9rem, 2.2vw, 1.65rem); color: #fff; background-color: var(--link-blue);
  background-image: linear-gradient(to right, var(--diagram-rule) 1px, transparent 1px),
    linear-gradient(to bottom, var(--diagram-rule) 1px, transparent 1px);
  background-size: 20% 20%;
}
.connection-diagram svg { width: 100%; align-self: center }
.diagram-label, .connection-diagram figcaption { font: .675rem/1.35 var(--mono); letter-spacing: .09em }
.diagram-label span { margin-right: .3rem }
.connection-diagram figcaption { justify-self: end }
button, .button {
  display: inline-flex; justify-content: space-between; align-items: center; gap: .85rem;
  min-height: 2.75rem; padding: .55rem .95rem; border: 1px solid var(--ink);
  border-radius: 0; color: #fff; background: var(--ink); font-weight: 650; font-size: .9rem;
}
.button { min-width: 10rem; min-height: 3.25rem; text-decoration: none }
button:hover, .button:hover { background: var(--blue-ink); border-color: var(--blue-ink) }
.quiet { background: var(--sheet); color: var(--ink); border-color: var(--hairline) }
.quiet:hover { background: var(--well); border-color: var(--field) }
.mast .quiet { border-color: var(--link-blue); background: var(--link-blue); color: #fff }
.mast .quiet:hover { border-color: var(--blue-ink); background: var(--blue-ink) }
button.danger { color: var(--stop); background: transparent; border-color: var(--hairline) }
button.danger:hover { background: var(--stop-wash); border-color: var(--stop) }
.section { border-top: 1px solid var(--hairline); padding: clamp(1.5rem, 3vw, 2.25rem) 0 clamp(2rem, 4vw, 3rem) }
.section-heading { margin-bottom: 1.15rem }
.section-heading .eyebrow { color: var(--blue-ink); margin-bottom: .5rem }
.split { display: flex; justify-content: space-between; align-items: end; flex-wrap: wrap; gap: .75rem }
.budget-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); border: 1px solid var(--hairline) }
.budget-cell { padding: clamp(.85rem, 2.4vw, 1.4rem); min-width: 0 }
.budget-cell + .budget-cell { border-left: 1px solid var(--hairline) }
.figure { display: flex; align-items: baseline; flex-wrap: wrap; gap: .3rem; margin: .5rem 0 }
.figure strong { font-size: clamp(1.3rem, 3vw, 2rem); color: var(--ink); letter-spacing: -.06em; overflow-wrap: anywhere; min-width: 0 }
.figure span { font-size: .91rem; color: var(--muted) }
meter { display: block; width: 100%; height: .65rem; accent-color: var(--link-blue) }
meter::-webkit-meter-bar { border: 0; border-radius: 0; background: var(--well) }
meter::-webkit-meter-optimum-value { background: var(--link-blue) }
meter::-moz-meter-bar { background: var(--link-blue) }
.form-inline { display: flex; align-items: center; gap: .4rem .65rem; flex-wrap: wrap; margin-top: .9rem }
label { font-weight: 650; font-size: .9rem }
input:not([type=checkbox]) {
  width: 100%; color: var(--ink); border: 1px solid var(--field); border-radius: 0;
  background: var(--sheet); min-height: 2.75rem; padding: .45rem .65rem;
}
.form-inline input:not([type=checkbox]) { width: 6.5rem; max-width: 100% }
.route-list { margin-top: 1.25rem; border-top: 1px solid var(--hairline) }
.route { border-bottom: 1px solid var(--hairline); padding: .9rem 0 }
.route-summary { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: .9rem }
.route-index {
  display: grid; place-items: center; min-width: 2.55rem; aspect-ratio: 1;
  background: var(--blue-wash); color: var(--blue-ink); font: 600 .8rem var(--mono);
}
.route-summary h3 span { color: var(--muted); font-size: .85rem; font-weight: 500; letter-spacing: 0 }
.route-summary p, .route-note { font-size: .83rem }
.route-summary p { margin-top: .3rem }
.route-note { margin: .65rem 0; color: var(--muted) }
.badge { font-size: .79rem; font-weight: 650; color: var(--muted); padding: .3rem .55rem; border: 1px solid var(--hairline) }
.badge.active { background: var(--blue-wash); color: var(--blue-ink) }
.badge.caution, .alert { background: var(--stop-wash); color: var(--stop) }
.route-actions { display: flex; flex-wrap: wrap; align-items: start; gap: .5rem 1rem; margin: .6rem 0 0 }
.route-actions details { max-width: 100% }
.route-actions details[open] { flex: 1 1 100%; margin-bottom: .3rem }
summary { min-height: 2.75rem; line-height: 2.75rem; color: var(--blue-ink); font-weight: 650 }
summary:hover { text-decoration: underline }
.stack { display: grid; gap: .6rem; justify-items: start }
.login-form { margin-top: 1.5rem; max-width: 25rem }
.login-form button { margin-top: .25rem }
.credential-form { padding: 1rem; border: 1px solid var(--hairline); background: var(--well); max-width: 37rem }
.credential-form > label:not(.check), .limits { width: 100% }
.credential-form input:not([type=checkbox]) { margin-top: .25rem }
.limits { display: grid; gap: .6rem; grid-template-columns: repeat(auto-fit,minmax(min(100%, 9rem),1fr)) }
.check { display: flex; gap: .55rem; align-items: baseline }
.check input { width: 1.15rem; height: 1.15rem; flex: none; accent-color: var(--link-blue) }
.notice, .alert, .empty-state { padding: .75rem 1rem; margin: .65rem 0 1rem; border: 1px solid var(--hairline) }
.notice { color: var(--blue-ink); background: var(--blue-wash) }
.empty-state { color: var(--muted); margin-bottom: 0 }
.key-list, .audit { list-style: none; padding: 0; margin: .75rem 0 0; border-top: 1px solid var(--hairline) }
.key-list li, .audit li {
  display: flex; align-items: center; flex-wrap: wrap; gap: .35rem 1rem;
  border-bottom: 1px solid var(--hairline); padding: .55rem 0;
}
.key-list form { margin-left: auto }
.table-wrap { overflow: auto }
table { width: 100%; min-width: 34rem; border-collapse: collapse; font-size: .87rem; text-align: left }
th, td { border-bottom: 1px solid var(--hairline); padding: .7rem; overflow-wrap: anywhere }
th { background: var(--well) }
.command { display: inline-block; max-width: 100%; padding: .75rem 1rem; margin-top: 1.35rem; color: var(--ink); background: var(--well) }
.command span { color: var(--blue-ink) }
.footer {
  display: flex; justify-content: space-between; flex-wrap: wrap; gap: .35rem 1rem;
  margin-top: 2rem; padding-block: 1rem 1.5rem;
  border-top: 1px solid var(--hairline); color: var(--muted); font-size: .71rem;
}
@media (max-width: 48rem) {
  .hero { gap: 1.5rem; grid-template-columns: 1fr; padding-block: 1.5rem 2.5rem }
  .connection-diagram { width: min(100%, 31rem) }
  h1 { font-size: clamp(2.75rem, 11vw, 5rem) }
  .mast-inner { grid-template-columns: 1fr auto }
  .mast-inner > :last-child { grid-column: 2; grid-row: 1 }
  .site-nav { grid-column: 1 / -1; grid-row: 2; gap: 1.5rem; padding-bottom: .35rem }
}
@media (max-width: 34rem) {
  .budget-grid { grid-template-columns: 1fr }
  .budget-cell + .budget-cell { border-left: 0; border-top: 1px solid var(--hairline) }
  .route-summary { grid-template-columns: auto minmax(0,1fr) }
  .route-summary .badge { grid-column: 2; justify-self: start }
  .diagram-label, .connection-diagram figcaption { font-size: .58rem }
}
@media (prefers-reduced-motion: no-preference) {
  a, button { transition: background-color 125ms ease, border-color 125ms ease, color 125ms ease }
}
`;
