import { expect, type Locator, type Page } from '@playwright/test';

export type Persona = 'Employee' | 'Manager' | 'Application owner' | 'Security officer' | 'IT administrator' | 'HR';

/** Page object for the app frame: fresh demo state, persona switch, navigation, clock, toasts. */
export class FlowApp {
  constructor(readonly page: Page) {}

  async start(path = '/') {
    await this.page.goto('./');
    await this.page.evaluate(() => localStorage.clear());
    await this.page.goto(`./#${path}`);
    await expect(this.page.locator('h1')).toBeVisible();
  }

  async go(path: string) {
    await this.page.goto(`./#${path}`);
    await expect(this.page.locator('h1')).toBeVisible();
  }

  async actAs(persona: Persona) {
    const select = this.page.getByLabel('Switch persona');
    const value = await select.locator('option', { hasText: new RegExp(` – ${persona}`) }).getAttribute('value');
    await select.selectOption(value!);
  }

  nav(name: string | RegExp): Locator {
    return this.page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name });
  }

  async pauseClock() {
    const live = this.page.getByRole('button', { name: 'Live' });
    if (await live.isVisible()) await live.click();
  }

  async jump(what: 'Plus one hour' | 'Plus one day' | 'Plus seven days', times = 1) {
    for (let i = 0; i < times; i++) await this.page.getByRole('button', { name: what }).click();
  }

  async expectToast(text: string | RegExp) {
    await expect(this.page.getByRole('status').filter({ hasText: text })).toBeVisible();
  }
}

/** Requests page: ask for access, read the status of a request. */
export class Requests {
  constructor(readonly page: Page) {}

  async ask(app: string, role: string, why: string, forWhom?: string) {
    if (forWhom) await this.page.getByLabel('For', { exact: true }).selectOption({ label: forWhom });
    await this.page.getByLabel('Application').selectOption({ label: app });
    await this.page.getByRole('radio', { name: role }).check();
    await this.page.getByLabel('Why do you need it?').fill(why);
    await this.page.getByRole('button', { name: 'Send request' }).click();
  }

  card(text: string | RegExp): Locator {
    return this.page.locator('article.req', { hasText: text }).first();
  }
}

/** Tasks page: pick a task, fill the Camunda form, complete it. */
export class Tasks {
  constructor(readonly page: Page) {}

  async open(name: string, about: string) {
    await this.page.locator('.task-list button', { hasText: name }).filter({ hasText: about }).first().click();
  }

  async decide(decision: 'Approve' | 'Reject', comment?: string) {
    await this.page.getByRole('radio', { name: decision }).check();
    if (comment) await this.page.getByLabel('Comment').fill(comment);
    await this.page.getByRole('button', { name: 'Complete task' }).click();
  }
}
