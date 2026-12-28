/** Updates the installed app from its own window several times in a row, as a person would. The older version is put back in between; what the
 *  app wrote down about the earlier updates stays. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url)), out = join(here, "out"), root = join(process.env.LOCALAPPDATA, "Cotal"), exe = join(root, "cotal-desktop.exe");
const config = join(process.env.APPDATA, "ai.cotal.desktop"), setup = process.argv[2], ROUNDS = Number(process.argv[3] ?? 3);
mkdirSync(out, { recursive: true });
let bad = 0;
const begun = Date.now(), at = () => `${((Date.now() - begun) / 1000).toFixed(1)}s`, say = (...all) => console.log(at(), ...all);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const installed = () => { try { return JSON.parse(readFileSync(join(root, "runtime", "package.json"), "utf8")).version; } catch { return undefined; } };
const names = () => spawnSync("powershell", ["-NoProfile", "-Command", "Get-Process | Where-Object { $_.ProcessName -like 'cotal*' -or $_.Path -like '*\\Cotal\\*' } | ForEach-Object { \"$($_.ProcessName) $($_.Id)\" }"], { encoding: "utf8" }).stdout.trim().replaceAll("\r\n", ", ");
const records = () => { for (const file of existsSync(config) ? readdirSync(config).filter(file => file.startsWith("desktop-update-run")) : []) { const path = join(config, file), about = statSync(path); say(`   ${file} ${about.size} bytes ${about.mtime.toISOString()} ${about.size ? readFileSync(path, "utf8") : ""}`); } };
const who = seconds => { const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "who.ps1"), ...(seconds ? ["-Seconds", String(seconds)] : [])], { stdio: ["ignore", "pipe", "pipe"] }); let text = ""; child.stdout.on("data", part => text += part); child.stderr.on("data", part => text += part); return new Promise(resolve => child.on("close", () => resolve(text.trim()))); };
const run = (file, args, limit) => { const done = spawnSync(file, args, { timeout: limit, windowsHide: true }); return done.status ?? done.error?.message; };

for (let round = 1; round <= ROUNDS; round++) {
  say(`=== update ${round}`);
  if (existsSync(exe)) {
    spawnSync("taskkill", ["/F", "/IM", "cotal-desktop.exe"]); await wait(2_000);
    say("taken off:", run(join(root, "uninstall.exe"), ["/S", `_?=${root}`], 300_000), "left:", existsSync(exe), names());
  }
  say("older version set up:", run(setup, ["/S"], 600_000), "version", installed());
  records();
  const PORT = 9333 + round;
  spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, detached: true, stdio: "ignore" }).unref();
  let browser, page;
  for (let i = 0; i < 120 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); } catch { await wait(500); } }
  if (!browser) {
    bad++; say("BAD  the window never opened; running:", names());
    console.log(spawnSync("powershell", ["-NoProfile", "-Command", `Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Measure-Object | ForEach-Object { "web view processes: $($_.Count)" }
      Get-Process cotal-desktop -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) window '$($_.MainWindowTitle)' $($_.MainWindowHandle) cpu $($_.CPU) started $($_.StartTime)" }
      foreach ($k in 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'HKCU:\\Software\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') { "$k $((Get-ItemProperty $k -ErrorAction SilentlyContinue).pv)" }
      Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddMinutes(-6) } -ErrorAction SilentlyContinue | Where-Object { $_.LevelDisplayName -eq 'Error' } | Select-Object -First 5 | ForEach-Object { "$($_.ProviderName) $($_.Id): $(($_.Message -split [char]10 | Select-Object -First 4) -join ' / ')" }
      Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object System.Drawing.Bitmap $b.Width, $b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen(0, 0, 0, 0, $i.Size); $i.Save('${join(out, "no-window.png").replaceAll("\\", "\\\\")}')`], { encoding: "utf8" }).stdout);
    break;
  }
  for (let i = 0; i < 60 && !page; i++) { page = browser.contexts().flatMap(context => context.pages()).find(item => !item.url().startsWith("about:")); if (!page) await wait(500); }
  await page.locator("main").waitFor({ timeout: 60_000 });
  await page.locator("#view-settings").click(); await page.locator("#settings-title").waitFor({ timeout: 10_000 });
  const updates = page.getByRole("region", { name: "Updates" });
  let pressed, until = Date.now() + 420_000, last = "";
  while (!pressed && Date.now() < until) {
    const text = (await updates.innerText()).replaceAll("\n", " | "); if (text !== last) say("   updates:", last = text);
    for (const label of ["Restart to update", "Download update", "Retry download", "Check for updates"]) {
      const button = updates.getByRole("button", { name: label });
      if (!await button.count() || !await button.first().isEnabled()) continue;
      if (label === "Restart to update") { await page.screenshot({ path: join(out, `${round}-ready.png`) }).catch(() => {}); pressed = Date.now(); }
      await button.first().click().catch(error => say("   not pressed:", error.message.split("\n")[0])); say("   pressed", label); await wait(pressed ? 0 : 3_000); break;
    }
    if (!pressed) await wait(1_000);
  }
  if (!pressed) { bad++; say("BAD  no Restart to update"); await page.screenshot({ path: join(out, `${round}-none.png`) }).catch(() => {}); break; }
  const seen = who(25); let refused = false; last = "";
  while (Date.now() - pressed < 300_000) {
    let text; try { text = (await page.locator("body").innerText({ timeout: 3_000 })).replaceAll("\n", " | "); } catch { say(`   the window is gone ${Date.now() - pressed} ms after the press`); break; }
    const words = /[^|]*(updated|update ready|Restarting|moved aside|record of the last)[^|]*(\|[^|]*){0,2}/i.exec(text)?.[0].trim() ?? ""; if (words !== last) say(`   +${Date.now() - pressed} ms:`, last = words);
    if (/wasn't updated|could not be moved aside|Access is denied/i.test(text)) { refused = true; await page.screenshot({ path: join(out, `${round}-refused.png`) }).catch(() => {}); say("   whole page:", text.slice(0, 1500)); break; }
    await wait(100);
  }
  say("   who has the files open:\n" + await seen);
  if (refused) { bad++; say(`BAD  update ${round} was refused`); records(); say(await who()); }
  else { const limit = Date.now() + 420_000; while (Date.now() < limit && installed() !== process.env.TARGET) await wait(1_000); await wait(20_000); const now = installed(); if (now !== process.env.TARGET) bad++; say(now === process.env.TARGET ? "ok  " : "BAD ", `update ${round} ended with version ${now}; running: ${names()}`); records(); }
  await browser.close().catch(() => {});
}
say(bad ? `${bad} BAD` : "all updates went through");
process.exit(bad ? 1 : 0);
