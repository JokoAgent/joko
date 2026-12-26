import type { Page } from "playwright-core";

export async function chooseSearchFilter(page: Page, field: string, option: string | RegExp): Promise<void> {
  await openSearchFilter(page);
  const trigger = page.locator(".conversation-search-filter label").filter({ has: page.getByText(field, { exact: true }) }).getByRole("combobox");
  const bounds = await trigger.boundingBox();
  if (bounds === null) throw new Error("Search filter trigger has no visible bounds.");
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.getByRole("listbox").getByRole("option", { name: option, exact: typeof option === "string" }).click();
}

export async function openSearchFilter(page: Page): Promise<void> {
  const filter = page.locator(".conversation-search-filter");
  if (await filter.getAttribute("open") === null) await filter.locator("summary").click();
}
