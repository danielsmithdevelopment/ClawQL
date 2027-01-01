/**
 * Browser helpers for a walk that is only allowed to do what a person can: move the
 * mouse, click what is on screen, type, and pick a file. Nothing here opens an address.
 */
import { expect } from "@playwright/test";

/** Shows the mouse and special keys in the recording. Never takes focus or clicks. */
export function showPointer() {
  const add = () => {
    if (document.getElementById("walk-pointer")) return;
    const dot = document.createElement("div");
    dot.id = "walk-pointer";
    dot.setAttribute("aria-hidden", "true");
    dot.style.cssText =
      "position:fixed;left:-40px;top:-40px;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgba(234,88,12,.45);border:2px solid #ea580c;z-index:2147483647;pointer-events:none;transition:transform .12s";
    document.documentElement.append(dot);
    window.addEventListener(
      "mousemove",
      (e) => {
        dot.style.left = `${e.clientX}px`;
        dot.style.top = `${e.clientY}px`;
      },
      true
    );
    window.addEventListener("mousedown", () => (dot.style.transform = "scale(.6)"), true);
    window.addEventListener("mouseup", () => (dot.style.transform = ""), true);
  };
  if (document.documentElement) add();
  document.addEventListener("DOMContentLoaded", add);
}

export function person(page) {
  const point = async (target) => {
    await expect(target).toBeVisible();
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 18 });
    await page.waitForTimeout(180);
  };
  return {
    async click(target) {
      await expect(target).toBeEnabled();
      await point(target);
      await target.click();
    },
    async type(target, text) {
      await point(target);
      await target.click();
      await target.pressSequentially(text, { delay: 22 });
    },
    async chooseFile(button, path) {
      const chooser = page.waitForEvent("filechooser");
      await point(button);
      await button.click();
      await (await chooser).setFiles(path);
    },
    look: (ms = 900) => page.waitForTimeout(ms),
  };
}
