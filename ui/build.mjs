#!/usr/bin/env node
/**
 * Bundles ui/src/studio.js + @modelcontextprotocol/ext-apps + AIyting editorial CSS
 * + assets/logo.svg into a single CSP-safe self-contained ui/studio.html.
 */

import * as esbuild from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "ui", "src", "studio.js");
const LOGO_PATH = path.join(ROOT, "assets", "logo.svg");
const OUT_HTML = path.join(ROOT, "ui", "studio.html");

const result = await esbuild.build({
  entryPoints: [ENTRY],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const logoSvg = readFileSync(LOGO_PATH, "utf8")
  .replace(/<style>[\s\S]*?<\/style>/gi, "")
  .replace(/width="512" height="512"/, 'width="24" height="24"')
  .trim();

const css = `
:root{
  --aiy-canvas:#141311;
  --aiy-surface:#1c1a17;
  --aiy-surface-elev:#23201c;
  --aiy-input:#151412;
  --aiy-ink:#f2ede6;
  --aiy-muted:#a39b90;
  --aiy-faint:#746d63;
  --aiy-line:rgba(232,225,214,.09);
  --aiy-line-strong:rgba(208,171,137,.24);
  --aiy-accent:#d0ab89;
  --aiy-accent-soft:rgba(208,171,137,.12);
  --aiy-primary:#ece5da;
  --aiy-primary-hover:#faf6f0;
  --aiy-on-primary:#181614;
  --aiy-ok:#54c27c;
  --aiy-ok-soft:rgba(84,194,124,.12);
  --aiy-err:#f07167;
  --aiy-err-soft:rgba(240,113,103,.12);
  --aiy-glow:radial-gradient(680px 420px at 78% 14%, rgba(208,171,137,.13), transparent 70%),
             radial-gradient(520px 380px at 14% 86%, rgba(160,122,86,.08), transparent 70%);
  --aiy-grid:rgba(232,225,214,.028);
  --aiy-shadow:0 24px 60px -28px rgba(0,0,0,.65);
}
:root[data-theme="light"],html.light{
  --aiy-canvas:#f5f4f0;
  --aiy-surface:#ffffff;
  --aiy-surface-elev:#faf8f4;
  --aiy-input:#f6f4ef;
  --aiy-ink:#24201c;
  --aiy-muted:#6c645a;
  --aiy-faint:#948b80;
  --aiy-line:rgba(48,44,41,.09);
  --aiy-line-strong:rgba(121,88,62,.26);
  --aiy-accent:#79583e;
  --aiy-accent-soft:rgba(121,88,62,.09);
  --aiy-primary:#2c2723;
  --aiy-primary-hover:#433b34;
  --aiy-on-primary:#faf8f5;
  --aiy-ok:#1f7a43;
  --aiy-ok-soft:rgba(31,122,67,.1);
  --aiy-err:#c43e36;
  --aiy-err-soft:rgba(196,62,54,.09);
  --aiy-glow:radial-gradient(640px 420px at 80% 10%, rgba(121,88,62,.09), transparent 70%),
             radial-gradient(500px 360px at 12% 90%, rgba(190,154,118,.1), transparent 70%);
  --aiy-grid:rgba(48,44,41,.035);
  --aiy-shadow:0 22px 52px -28px rgba(48,44,41,.18);
}

*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  background:var(--aiy-canvas);
  color:var(--aiy-ink);
  font-family:var(--font-sans,"Noto Sans SC","PingFang SC","Segoe UI",-apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif);
  font-size:14px;
  line-height:1.55;
  -webkit-font-smoothing:antialiased;
}
.page{
  min-height:100vh;
  background-image:
    var(--aiy-glow),
    linear-gradient(to right, var(--aiy-grid) 1px, transparent 1px),
    linear-gradient(to bottom, var(--aiy-grid) 1px, transparent 1px);
  background-size:auto, 48px 48px, 48px 48px;
  display:flex;
  flex-direction:column;
}

/* Masthead */
.masthead{
  max-width:1120px;width:100%;margin:0 auto;
  padding:20px 28px;
  display:flex;align-items:center;justify-content:space-between;gap:16px;
}
.brand{display:flex;align-items:center;gap:10px}
.brand-mark{
  width:34px;height:34px;border-radius:10px;
  display:grid;place-items:center;
  background:var(--aiy-surface);
  border:1px solid var(--aiy-line-strong);
  color:var(--aiy-accent);
}
.brand-name{font-size:17px;font-weight:750;letter-spacing:-.02em}
.brand-tag{
  font-size:12px;font-weight:600;color:var(--aiy-accent);
  padding:2px 8px;border-radius:999px;background:var(--aiy-accent-soft);
}
.nav-actions{display:flex;align-items:center;gap:14px}
.link-btn{
  appearance:none;background:none;border:0;padding:4px 2px;cursor:pointer;
  color:var(--aiy-muted);font-size:13px;font-family:inherit;transition:color .15s;
}
.link-btn:hover{color:var(--aiy-ink)}
.pill{
  display:inline-flex;align-items:center;gap:6px;
  font-size:12.5px;font-weight:600;padding:5px 11px;border-radius:999px;
  background:var(--aiy-surface);border:1px solid var(--aiy-line);color:var(--aiy-muted);
}
.pill-dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{color:var(--aiy-ok);border-color:rgba(84,194,124,.32);background:var(--aiy-ok-soft)}

/* Auth Stage */
.auth-stage{
  flex:1;
  max-width:1120px;width:100%;margin:0 auto;
  padding:20px 28px 48px;
  display:grid;
  grid-template-columns:minmax(0,1.18fr) minmax(340px,420px);
  align-items:center;
  gap:56px;
}
.editorial-col{display:flex;flex-direction:column;gap:20px;max-width:560px}
.eyebrow{
  font-size:12px;font-weight:700;letter-spacing:.12em;color:var(--aiy-accent);
}
.eyebrow.small{font-size:11.5px;margin-bottom:4px}
.hero-title{
  margin:0;
  font-size:clamp(2.1rem,3.6vw,3rem);
  line-height:1.14;
  font-weight:780;
  letter-spacing:-.03em;
}
.accent-text{color:var(--aiy-accent)}
.hero-copy{
  margin:0;color:var(--aiy-muted);font-size:14.5px;line-height:1.7;max-width:48ch;
}
.spec-list{margin-top:8px;display:flex;flex-direction:column}
.spec-row{
  display:grid;grid-template-columns:34px minmax(0,1fr);gap:12px;
  padding:14px 0;border-top:1px solid var(--aiy-line);
}
.spec-num{
  font-size:12.5px;font-weight:700;color:var(--aiy-accent);
  font-variant-numeric:tabular-nums;padding-top:2px;
}
.spec-body{display:flex;flex-direction:column;gap:3px}
.spec-body strong{font-size:14px;font-weight:650;color:var(--aiy-ink)}
.spec-body span{font-size:13px;color:var(--aiy-muted)}

/* Auth Panel */
.auth-panel{
  background:var(--aiy-surface);
  border:1px solid var(--aiy-line-strong);
  border-radius:18px;
  padding:28px;
  box-shadow:var(--aiy-shadow);
  position:relative;
  overflow:hidden;
}
.auth-panel::before{
  content:"";position:absolute;inset:0 0 auto 0;height:1px;
  background:linear-gradient(90deg, transparent, var(--aiy-accent), transparent);
  opacity:.65;
}
.panel-head h2{margin:0 0 6px;font-size:20px;font-weight:720;letter-spacing:-.015em}
.panel-head p{margin:0 0 20px;font-size:13px;color:var(--aiy-muted)}
.auth-form{display:flex;flex-direction:column;gap:15px}
.field{display:flex;flex-direction:column;gap:7px}
.field-label-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.field-label{font-size:13px;font-weight:600;color:var(--aiy-ink)}
.input-wrap{position:relative;display:flex;align-items:center}
.input{
  width:100%;height:42px;padding:0 13px;border-radius:10px;
  background:var(--aiy-input);
  border:1px solid var(--aiy-line);
  color:var(--aiy-ink);font-size:14px;font-family:inherit;
  outline:none;transition:border-color .15s, box-shadow .15s;
}
.input.has-icon{padding-right:40px}
.input::placeholder{color:var(--aiy-faint)}
.input:focus{border-color:var(--aiy-accent);box-shadow:0 0 0 3px var(--aiy-accent-soft)}
.icon-btn{
  position:absolute;right:8px;top:50%;transform:translateY(-50%);
  width:30px;height:30px;border-radius:7px;border:0;background:transparent;
  color:var(--aiy-muted);display:grid;place-items:center;cursor:pointer;
}
.icon-btn:hover{color:var(--aiy-ink);background:var(--aiy-surface-elev)}
.inline-link{
  appearance:none;background:none;border:0;padding:0;cursor:pointer;
  color:var(--aiy-muted);font-size:12.5px;font-family:inherit;
}
.inline-link:hover{color:var(--aiy-accent)}
.inline-link.strong{color:var(--aiy-accent);font-weight:650}

.btn{
  appearance:none;height:42px;padding:0 16px;border-radius:10px;
  font-size:14px;font-weight:650;font-family:inherit;cursor:pointer;
  border:1px solid transparent;transition:transform .12s, background .15s, border-color .15s, opacity .15s;
}
.btn.sm{height:34px;padding:0 13px;font-size:13px;border-radius:8px}
.btn.full{width:100%}
.btn:disabled{opacity:.55;cursor:default}
.btn.primary{background:var(--aiy-primary);color:var(--aiy-on-primary)}
.btn.primary:hover:not(:disabled){background:var(--aiy-primary-hover);transform:translateY(-1px)}
.btn.subtle{background:var(--aiy-surface-elev);color:var(--aiy-ink);border-color:var(--aiy-line)}
.btn.subtle:hover:not(:disabled){border-color:var(--aiy-line-strong)}
.btn.ghost{background:transparent;color:var(--aiy-muted)}
.btn.ghost:hover:not(:disabled){color:var(--aiy-ink);background:var(--aiy-surface-elev)}

.panel-footer{
  margin-top:18px;padding-top:16px;border-top:1px solid var(--aiy-line);
  display:flex;align-items:center;justify-content:center;gap:6px;
  font-size:13px;color:var(--aiy-muted);
}
.security-note{
  margin-top:12px;text-align:center;font-size:12px;color:var(--aiy-faint);
}
code{
  font-family:inherit;font-weight:600;color:var(--aiy-muted);
  padding:1px 5px;border-radius:5px;background:var(--aiy-surface-elev);
}

/* Notices */
.notice{
  padding:10px 13px;border-radius:10px;font-size:13px;margin-bottom:14px;
  border:1px solid var(--aiy-line);background:var(--aiy-surface-elev);color:var(--aiy-ink);
  word-break:break-word;
}
.notice.ok{background:var(--aiy-ok-soft);color:var(--aiy-ok);border-color:rgba(84,194,124,.32)}
.notice.err{background:var(--aiy-err-soft);color:var(--aiy-err);border-color:rgba(240,113,103,.32)}
.notice.info{background:var(--aiy-accent-soft);color:var(--aiy-accent);border-color:var(--aiy-line-strong)}

/* Workspace (Logged-in) */
.workspace{
  max-width:1120px;width:100%;margin:0 auto;
  padding:8px 28px 40px;display:flex;flex-direction:column;gap:18px;
}
.overview-grid{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr);gap:18px}
.surface{
  background:var(--aiy-surface);border:1px solid var(--aiy-line);
  border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:16px;
}
.ledger-card{border-color:var(--aiy-line-strong);position:relative;overflow:hidden}
.ledger-card::before{
  content:"";position:absolute;inset:0 0 auto 0;height:1px;
  background:linear-gradient(90deg, transparent, var(--aiy-accent), transparent);opacity:.6;
}
.ledger-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.account-title{font-size:20px;font-weight:750;letter-spacing:-.02em}
.meta-line{font-size:13px;color:var(--aiy-muted);margin-top:2px}
.compact-actions{display:flex;gap:6px;flex-wrap:wrap}
.ledger-metrics{
  display:grid;grid-template-columns:1.25fr 1fr;gap:12px;
  padding:16px;border-radius:12px;background:var(--aiy-input);border:1px solid var(--aiy-line);
}
.metric-label{font-size:12.5px;color:var(--aiy-muted);display:block}
.metric-value-row{display:flex;align-items:baseline;gap:5px;margin:4px 0 2px}
.metric-value{font-size:30px;font-weight:780;line-height:1.1;color:var(--aiy-accent);font-variant-numeric:tabular-nums}
.metric-unit{font-size:13px;color:var(--aiy-muted)}
.metric-value-sm{font-size:22px;font-weight:720;margin:6px 0 2px;font-variant-numeric:tabular-nums}
.metric-sub{font-size:12.5px;color:var(--aiy-faint)}
.ledger-footer{display:flex;gap:8px;flex-wrap:wrap}

.section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px}
.section-head.wrap{flex-wrap:wrap}
.section-head h3{margin:0;font-size:16px;font-weight:700}
.hint-text{font-size:12.5px;color:var(--aiy-muted)}
.preset-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.preset-item{
  text-align:left;padding:12px 13px;border-radius:11px;cursor:pointer;
  background:var(--aiy-input);border:1px solid var(--aiy-line);
  color:var(--aiy-ink);font-family:inherit;transition:border-color .15s, transform .12s;
}
.preset-item:hover{border-color:var(--aiy-line-strong);transform:translateY(-1px)}
.preset-title{font-size:13.5px;font-weight:650;margin-bottom:3px}
.preset-desc{font-size:12.5px;color:var(--aiy-muted);line-height:1.45}

.catalog-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.search-input{
  height:34px;padding:0 11px;border-radius:8px;width:180px;
  background:var(--aiy-input);border:1px solid var(--aiy-line);
  color:var(--aiy-ink);font-size:13px;font-family:inherit;outline:none;
}
.search-input:focus{border-color:var(--aiy-accent)}
.segmented{
  display:inline-flex;padding:3px;border-radius:9px;
  background:var(--aiy-input);border:1px solid var(--aiy-line);
}
.seg-btn{
  border:0;background:transparent;color:var(--aiy-muted);
  padding:4px 10px;border-radius:6px;font-size:12.5px;font-weight:600;
  cursor:pointer;font-family:inherit;
}
.seg-btn.active{background:var(--aiy-surface-elev);color:var(--aiy-ink)}
.model-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.model-tile{
  padding:12px 13px;border-radius:11px;
  background:var(--aiy-input);border:1px solid var(--aiy-line);
  display:flex;flex-direction:column;gap:8px;
}
.model-top{display:flex;align-items:center;gap:8px;min-width:0}
.kind-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
.kind-dot.image{background:var(--aiy-accent)}
.kind-dot.video{background:var(--aiy-ok)}
.model-name{font-size:13.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.model-bottom{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
.model-meta{color:var(--aiy-faint)}
.model-price{color:var(--aiy-accent);font-weight:650;font-variant-numeric:tabular-nums}
.empty{font-size:13px;color:var(--aiy-muted);padding:12px 0}
.loading-stage{flex:1;display:grid;place-items:center;padding:40px}
.loading-pill{
  padding:10px 18px;border-radius:999px;font-size:13px;color:var(--aiy-muted);
  background:var(--aiy-surface);border:1px solid var(--aiy-line);
}

/* Responsive: aux pane / narrow sidebar */
@media(max-width:860px){
  .masthead{padding:14px 16px}
  .auth-stage{grid-template-columns:1fr;gap:24px;padding:10px 16px 28px;align-items:start}
  .editorial-col{order:2;gap:14px}
  .auth-panel{order:1;padding:22px}
  .hero-title{font-size:1.65rem}
  .workspace{padding:6px 16px 28px}
  .overview-grid{grid-template-columns:1fr}
  .preset-list{grid-template-columns:1fr}
  .model-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:520px){
  .nav-actions .link-btn{display:none}
  .ledger-metrics{grid-template-columns:1fr}
  .model-grid{grid-template-columns:1fr}
}
`.trim();

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AIyting Studio</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>window.__AIYTING_LOGO_SVG__ = ${JSON.stringify(logoSvg)};</script>
<script>${jsCode}</script>
</body>
</html>
`;

writeFileSync(OUT_HTML, html, "utf8");
console.log(`Built ui/studio.html (${Buffer.byteLength(html, "utf8")} bytes)`);
