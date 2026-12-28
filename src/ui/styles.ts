// The one stylesheet for every server-rendered page (owner inbox, owner account, operator, legal and SMS pages).
// Colours, fonts and corners come only from the brand tokens (src/ui/brand.ts) as --k-* variables; docs/BRAND.md has
// the rules. No web fonts: the pages' CSP allows none. Each block below styles one component from src/ui/components.ts
// or one layout from src/ui/page.ts, so a change to a component is made once, here.
import { BRAND_CSS_VARS } from "./brand";

// Page ground, type and plain elements.
const BASE = `body{font-family:var(--k-font);margin:0;background:var(--k-bg);color:var(--k-ink);line-height:1.5}
main{max-width:44rem;margin:0 auto;padding:1.5rem 1rem 4rem}h1{font-size:1.5rem;font-weight:500;letter-spacing:-0.02em;margin:.5rem 0 1rem}
h2{font-size:1.1rem;font-weight:500;margin:2rem 0 .75rem}strong,b{font-weight:500}a{color:var(--k-ink)}
:focus-visible{outline:2px solid var(--k-ink);outline-offset:2px}
.meta{color:var(--k-muted);font-size:.9rem}.empty{color:var(--k-muted)}.lede{margin:0 0 1.5rem}.note{color:var(--k-muted);font-size:.875rem;margin:.75rem 0 0}
.num{font:500 .8125rem/1 var(--k-mono)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
a.name{font-weight:500;text-decoration:none}a.name:hover{text-decoration:underline}
dl{margin:0}dt{color:var(--k-muted);font-size:.875rem;margin:.75rem 0 0}dt:first-child{margin-top:0}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}`;

// Cards: white on the ground, hairline border, large corner.
const CARDS = `article{background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg);padding:1rem;margin:0 0 1rem}`;

// Buttons: tonal by default, one filled .primary per screen. They answer the pointer and press on click.
const BUTTONS = `button{font:inherit;font-weight:500;padding:.5rem 1rem;border-radius:var(--k-radius-md);border:1px solid var(--k-line);background:var(--k-surface);color:var(--k-ink);cursor:pointer;transition:border-color .15s,filter .15s,transform .1s}
button:hover{border-color:var(--k-muted)}button:active{transform:translateY(1px)}
button.primary{background:var(--k-ink);border-color:var(--k-ink);color:var(--k-ink-on)}button.primary:hover{filter:brightness(1.18)}
.row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}`;

// Form fields: label above, hint under the label, error under the control. Borders use muted, not line, for 3:1.
const FIELDS = `form{margin:.5rem 0 0}label{display:flex;gap:.4rem;align-items:flex-start}label.stack{flex-direction:column;gap:.25rem}
input[type=text],input[type=email],input[type=password],input[type=tel],select{font:inherit;color:inherit;padding:.45rem .6rem;border:1px solid var(--k-muted);border-radius:var(--k-radius-md);background:var(--k-card);width:100%;max-width:24rem;box-sizing:border-box}
textarea{width:100%;box-sizing:border-box;min-height:6rem;font:inherit;color:inherit;padding:.5rem;border:1px solid var(--k-muted);border-radius:var(--k-radius-md);background:var(--k-card)}
fieldset{border:0;padding:0;margin:0 0 1.25rem}legend{font-weight:500;padding:0;margin:0 0 .25rem}
.field{margin:0 0 1.25rem}.field>label,.label-row>label{display:block;font-weight:500;margin:0 0 .25rem}
.label-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;column-gap:1rem}.label-row a{font-size:.9375rem;font-weight:500;text-decoration:none}.label-row a:hover{color:var(--k-muted)}
.hint{color:var(--k-muted);font-size:.875rem;margin:0 0 .5rem}
[aria-invalid=true]{border-color:var(--k-error-line);box-shadow:inset 0 0 0 1px var(--k-error-line)}
.field-error,.form-error{background:var(--k-error-bg);border:1px solid var(--k-error-line);border-radius:var(--k-radius-md);padding:.5rem .75rem;margin:.5rem 0 0;font-size:.9375rem}.form-error{margin:1rem 0 0}
.check+.check{margin-top:.5rem}.field>.check{display:flex;gap:.625rem;align-items:flex-start;font-weight:400}
.check input{appearance:none;display:grid;place-content:center;width:1.25rem;height:1.25rem;margin:.15rem 0 0;flex:none;border:1px solid var(--k-muted);border-radius:var(--k-radius-sm);background:var(--k-card);cursor:pointer}
.check input::before{content:"";width:.3rem;height:.6rem;border:solid var(--k-ink-on);border-width:0 2px 2px 0;transform:translateY(-1px) rotate(45deg);visibility:hidden}
.check input:checked{background:var(--k-ink);border-color:var(--k-ink)}.check input:checked::before{visibility:visible}`;

// Status chips and count badges: a state, never decoration.
const CHIPS = `.chip{display:inline-block;font-size:.8125rem;font-weight:500;padding:.05rem .5rem;border-radius:var(--k-radius-sm);background:var(--k-surface);border:1px solid var(--k-line)}
.chip-care{background:var(--k-warn-bg);border-color:var(--k-warn-line)}.chip-late{background:var(--k-alert);border-color:var(--k-alert);color:var(--k-card)}.chip-ok{background:var(--k-ok-bg);border-color:var(--k-ok-line)}
.badge{font:500 .8125rem/1 var(--k-mono);padding:.2rem .375rem;border-radius:var(--k-radius-sm);background:var(--k-ink);color:var(--k-ink-on)}
.stars{letter-spacing:1px;white-space:nowrap}`;

// Notices: one line that something worked (.notice) or must be fixed (.notice.error); .care marks a flagged draft.
const NOTICES = `.notice{background:var(--k-ok-bg);border:1px solid var(--k-ok-line);border-radius:var(--k-radius-md);padding:.5rem .75rem}.error{background:var(--k-error-bg);border-color:var(--k-error-line)}
.care{display:flex;gap:.75rem;padding:.875rem 1rem;background:var(--k-warn-bg);border:1px solid var(--k-warn-line);border-radius:var(--k-radius-md)}.care p{margin:0}.care ul{margin:.375rem 0 0;padding-left:1.25rem}.care svg{flex:none;margin-top:.15rem}`;

// Tables of short values (the operator dashboard).
const TABLES = `.table{overflow-x:auto;margin:.75rem 0 0}table{border-collapse:collapse;width:100%;font-size:.9375rem}
th,td{text-align:left;font-weight:400;padding:.4rem .75rem .4rem 0;border-top:1px solid var(--k-line);vertical-align:top}thead th,thead td{border-top:0;color:var(--k-muted);font-size:.875rem}
h3{font-size:1rem;font-weight:500;margin:1.25rem 0 .5rem}article>h3:first-child{margin-top:0}h4{font-size:.9375rem;font-weight:500;margin:1.25rem 0 .5rem}`;

// Plain layout's top line: a back link on the left, Sign out on the right.
const TOP_LINE = `.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.5rem 1rem;margin:0 0 .5rem}.top form,.top .back{margin:0}
.back{display:inline-block;font-size:.9375rem;margin:0 0 1rem;font-weight:500;text-decoration:none}.back:hover{color:var(--k-muted)}`;

// Auth layout (sign-up, sign-in, sign-in link, reset): one narrow card under the wordmark.
const AUTH = `body.auth main{max-width:26rem;padding:2.5rem 1rem 4rem}
.wordmark{display:inline-block;font-size:1.25rem;font-weight:500;letter-spacing:-0.03em;text-decoration:none;margin:0 0 1.25rem}
.panel{background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg);padding:1.75rem 1.5rem}.panel a{text-decoration-thickness:1px;text-underline-offset:.2em}
body.auth h1{font-size:1.75rem;line-height:1.2;letter-spacing:-0.03em;margin:0 0 .5rem}.panel form{margin:1.5rem 0 0}
body.auth input[type=text],body.auth input[type=email],body.auth input[type=password]{max-width:none;min-height:2.75rem;padding:.5rem .75rem;border-color:var(--k-muted)}
body.auth button.primary{width:100%;min-height:2.75rem;margin-top:.25rem}
.alt{list-style:none;display:grid;gap:.5rem;padding:1.5rem 0 0;margin:1.5rem 0 0;border-top:1px solid var(--k-line)}
.alt a{display:flex;align-items:center;justify-content:center;min-height:2.75rem;box-sizing:border-box;padding:.5rem 1rem;text-align:center;font-weight:500;text-decoration:none;background:var(--k-surface);border:1px solid var(--k-line);border-radius:var(--k-radius-md)}.alt a:hover{border-color:var(--k-muted)}
@media (max-width:30rem){body.auth main{padding-top:1.5rem}.panel{padding:1.5rem 1.25rem}}`;

// App layout (the reply inbox): a top bar across the page, then a wide main area.
const APP_BAR = `body.app main{max-width:80rem;padding:1.5rem 1.5rem 4rem}body[aria-busy=true] main{opacity:.6;transition:opacity .15s .1s}body.app .notice{margin:0 0 1.25rem}
.appbar{border-bottom:1px solid var(--k-line)}.appbar-in{max-width:80rem;margin:0 auto;padding:0 1.5rem;display:flex;flex-wrap:wrap;align-items:center;gap:.25rem 1.25rem;min-height:3.75rem}
.appbar-word{font-size:1.25rem;font-weight:500;letter-spacing:-0.03em;text-decoration:none}.appbar-where{font-weight:500}
.appbar-nav{display:flex;gap:1.5rem;align-self:stretch}.appbar-nav a{display:inline-flex;align-items:center;gap:.375rem;font-weight:500;text-decoration:none;border-bottom:2px solid transparent}
.appbar-nav a[aria-current=page]{border-bottom-color:var(--k-ink)}.appbar-grow{flex:1 1 auto}.appbar form{margin:0}.appbar button{padding:.4rem .875rem;font-size:.875rem}
@media (max-width:56rem){body.app main{padding:1rem 1rem 0}.appbar-in{padding:.5rem 1rem;min-height:0}.appbar-nav{order:5;flex:1 1 100%;min-height:2.75rem}.appbar-grow{display:none}.appbar-where,.switcher{flex:1 1 0;min-width:0}.switcher summary,.appbar-where{max-width:100%;box-sizing:border-box;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}`;

// The business and location switcher in the top bar: a disclosure that opens a list grouped by business.
const SWITCHER = `.switcher{position:relative}.switcher summary{list-style:none;display:inline-flex;align-items:center;gap:.5rem;min-height:2.5rem;padding:0 .625rem;border-radius:var(--k-radius-md);font-weight:500;cursor:pointer}
.switcher summary::-webkit-details-marker{display:none}.switcher summary svg{flex:none}.switcher-now{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.switcher summary:hover,.switcher[open] summary{background:var(--k-surface)}
.switcher-pop{position:absolute;top:calc(100% + .375rem);left:0;z-index:2;min-width:18rem;max-width:calc(100vw - 2rem);box-sizing:border-box;background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg);padding:.5rem;box-shadow:0 .5rem 1.5rem var(--k-line)}
.switcher-grp{margin:.5rem .625rem .25rem;font-size:.8125rem;font-weight:500;color:var(--k-muted)}.switcher-grp:first-child{margin-top:.25rem}
.switcher form{margin:0}.switcher-opt{display:flex;align-items:center;gap:.625rem;width:100%;min-height:2.75rem;box-sizing:border-box;padding:0 .625rem;border:0;border-radius:var(--k-radius-md);background:none;font:inherit;font-weight:400;color:var(--k-ink);text-align:left;text-decoration:none;cursor:pointer}
button.switcher-opt:hover,a.switcher-opt:hover{background:var(--k-surface);transform:none}.switcher-opt[aria-current=true]{background:var(--k-surface);font-weight:500;cursor:default}
.switcher-name{flex:1 1 auto}.switcher-foot{margin-top:.375rem;border-top:1px solid var(--k-line);border-radius:0;padding-top:.375rem}`;

// A side menu (Settings): labelled groups of links; the current one has a grey fill.
const SIDENAV = `.sidenav-grp{margin:0 .75rem .5rem;font-size:.8125rem;font-weight:500;color:var(--k-muted)}.sidenav ul{list-style:none;margin:0 0 1.25rem;padding:0}
.sidenav a{display:flex;align-items:center;min-height:2.5rem;padding:0 .75rem;border-radius:var(--k-radius-md);text-decoration:none}.sidenav a:hover{background:var(--k-surface)}
.sidenav a[aria-current=page]{background:var(--k-surface);font-weight:500}`;

// Account pages in the app layout: the business page's location list and Settings (side menu beside the section).
const ACCOUNT = `.acct{max-width:44rem}.acct h1{font-size:1.75rem;letter-spacing:-0.03em;margin:0 0 .25rem}.acct .lede{color:var(--k-muted)}
.acct-locs{list-style:none;margin:0;padding:0;display:grid;gap:.75rem}.acct-loc{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1rem;background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg);padding:1rem 1.25rem}
.acct-loc h2{margin:0;font-size:1.0625rem;flex:1 1 auto}.acct-loc form{margin:0}
.settings{display:flex;flex-wrap:wrap;gap:2.5rem;align-items:flex-start}.settings .sidenav{flex:1 1 12rem;max-width:14rem;margin-left:-.75rem}
.settings-main{flex:999 1 30rem;min-width:0;max-width:44rem}.settings-main h1{font-size:1.75rem;letter-spacing:-0.03em;margin:0 0 .25rem}.settings-main .lede{color:var(--k-muted)}
.settings-main section{background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg);padding:1.5rem;margin:0 0 1rem}.settings-main section h2{margin:0 0 .25rem;font-size:1.125rem}
.settings-main section form{margin:1rem 0 0}.settings-main .field{margin:0 0 1rem}
@media (max-width:56rem){.settings{gap:1rem}.settings .sidenav{max-width:none;flex-basis:100%;margin-left:0}.settings .sidenav ul{display:flex;flex-wrap:wrap;gap:.25rem}}`;

// In-page tabs: a segmented control of links.
const TABS = `.tabs{display:flex;gap:.25rem;padding:.25rem;background:var(--k-surface);border-radius:var(--k-radius-md)}
.tabs a{flex:1 1 0;display:inline-flex;justify-content:center;align-items:center;gap:.375rem;min-height:2.25rem;border-radius:var(--k-radius-sm);font-size:.875rem;font-weight:500;text-decoration:none;color:var(--k-muted)}
.tabs a:hover{color:var(--k-ink)}.tabs a[aria-current=page]{background:var(--k-card);color:var(--k-ink);box-shadow:0 0 0 1px var(--k-line)}`;

// The reply inbox (src/inbox/http.ts): the review list beside the open draft; on a phone the open draft first, the
// list under it, and Approve and Reject held at the bottom of the screen (not under a note, see openDraft there).
const INBOX = `.ib-grid{display:grid;grid-template-columns:minmax(18rem,23.75rem) minmax(0,1fr);grid-template-areas:"head open" "rows open";grid-template-rows:auto 1fr;column-gap:1.5rem;align-items:start}
.ib-head{grid-area:head;background:var(--k-card);border:1px solid var(--k-line);border-bottom:0;border-radius:var(--k-radius-lg) var(--k-radius-lg) 0 0;padding:1rem}
.ib-head h1{font-size:1.375rem;margin:0 0 .75rem;line-height:1.2}.ib-head p{margin:.625rem 0 0;font-size:.8125rem;color:var(--k-muted)}
.ib-rows{grid-area:rows;background:var(--k-card);border:1px solid var(--k-line);border-top:0;border-radius:0 0 var(--k-radius-lg) var(--k-radius-lg);overflow:hidden}
.ib-rows h2{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);margin:0}
.ib-rows ul{list-style:none;margin:0;padding:0}.ib-empty-rows{margin:0;padding:1rem;color:var(--k-muted);border-top:1px solid var(--k-line)}
.ib-row{display:block;padding:.875rem 1rem;text-decoration:none;border-top:1px solid var(--k-line)}.ib-row:hover{background:var(--k-bg)}.ib-row[aria-current=true]{background:var(--k-surface)}
.ib-row-top{display:flex;align-items:center;gap:.625rem}.ib-who{font-weight:500;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ib-date{font:400 .8125rem var(--k-mono);color:var(--k-muted);white-space:nowrap}
.ib-snip{display:block;margin:.25rem 0 0;font-size:.875rem;color:var(--k-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ib-chips{display:flex;flex-wrap:wrap;gap:.375rem;margin:.5rem 0 0}
.ib-open{grid-area:open;margin:0;padding:0;background:var(--k-card);border:1px solid var(--k-line);border-radius:var(--k-radius-lg)}
.ib-review{padding:1.5rem 1.75rem;border-bottom:1px solid var(--k-line)}.ib-review-top{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem;margin:0 0 .75rem}
.ib-review-top .stars{font-size:1.125rem;letter-spacing:2px}.ib-review-top .meta{flex:1 1 auto}.ib-pos{color:var(--k-muted)}
.ib-text{margin:0;font-size:1.125rem;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}.ib-text.empty{font-size:1rem}
.ib-body{padding:1.5rem 1.75rem 1.75rem;display:flex;flex-direction:column;gap:1.25rem}
.ib-form{margin:0;display:flex;flex-direction:column;gap:1.25rem}.ib-form .label-row{margin:0 0 .5rem}.ib-form .hint{margin:0}
.ib-form textarea{min-height:7rem;font-size:1.0625rem;line-height:1.6;padding:.875rem 1rem;resize:vertical}
.ib-confirm{flex:1 1 100%;margin:0 0 .25rem;display:flex;gap:.625rem;align-items:flex-start;padding:.75rem .875rem;border:1px solid var(--k-line);border-radius:var(--k-radius-md);cursor:pointer}
.ib-confirm input{width:1.25rem;height:1.25rem;margin:.1rem 0 0;flex:none;accent-color:var(--k-ink)}
.ib-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}.ib-actions button{min-height:2.75rem;padding:.5rem 1.125rem}.ib-actions .primary{margin-right:auto}
.ib-reply{margin:0;font-size:1.0625rem;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--k-surface);border-radius:var(--k-radius-md);padding:.875rem 1rem}
.ib-none{padding:2.5rem 1.75rem;text-align:center}.ib-none p{margin:0}.ib-none .hint{margin:.375rem 0 0}
@media (max-width:56rem){.ib-grid{grid-template-columns:minmax(0,1fr);grid-template-areas:"head" "open" "rows";grid-template-rows:none;row-gap:1rem}
.ib-head{border-bottom:1px solid var(--k-line);border-radius:var(--k-radius-lg)}.ib-head p{display:none}
.ib-rows{border-top:1px solid var(--k-line);border-radius:var(--k-radius-lg);margin-bottom:1.5rem}.ib-rows h2{position:static;width:auto;height:auto;clip-path:none;font-size:1rem;padding:.875rem 1rem}
.ib-review,.ib-body{padding:1.125rem 1rem}
.ib-actions{position:sticky;bottom:0;margin:0 -1rem -1.125rem;padding:.75rem 1rem 1rem;background:var(--k-card);border-top:1px solid var(--k-line);border-radius:0 0 var(--k-radius-lg) var(--k-radius-lg)}
.ib-actions.unpinned{position:static}.ib-actions button{min-height:3rem}.ib-actions .primary{flex:1 1 auto;margin-right:0}}`;

export const PAGE_CSS = [
  BRAND_CSS_VARS,
  BASE,
  CARDS,
  BUTTONS,
  FIELDS,
  CHIPS,
  NOTICES,
  TABLES,
  TOP_LINE,
  AUTH,
  APP_BAR,
  TABS,
  SWITCHER,
  SIDENAV,
  ACCOUNT,
  INBOX,
].join("\n");
