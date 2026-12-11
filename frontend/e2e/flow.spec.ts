import { expect, test } from '@playwright/test';
import { FlowApp, Requests, Tasks } from './flow';

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  test.info().annotations.push({ type: 'errors', description: '' });
  (page as unknown as { __errors: string[] }).__errors = errors;
});
test.afterEach(async ({ page }) => {
  expect((page as unknown as { __errors: string[] }).__errors, 'no errors in the browser console').toEqual([]);
});

test('a manager asks for a privileged role for her report: owner, then a security officer approve', async ({ page }) => {
  const app = new FlowApp(page), requests = new Requests(page), tasks = new Tasks(page);
  await app.start();
  await app.actAs('Manager');
  await page.getByLabel('For', { exact: true }).selectOption({ label: 'Sophie Huber' });
  await page.getByRole('radio', { name: /Administrator/ }).check();
  await expect(page.getByTestId('route-preview')).toContainText('application owner (Gergő Kovács) → a security officer. Valid for 30 days');
  await requests.ask('Customer CRM', 'Administrator privileged', 'Sophie runs the CRM data cleanup this quarter', 'Sophie Huber');
  await app.expectToast(/started: Application owner approval/);

  await app.actAs('Application owner');
  await app.nav(/Tasks/).click();
  await tasks.open('Application owner approval', 'Sophie Huber');
  await expect(page.getByRole('heading', { name: /Sophie Huber needs Administrator in Customer CRM/ })).toBeVisible();
  await tasks.decide('Approve');
  await app.expectToast('Done – the process moved on');

  await app.actAs('Security officer');
  await app.nav(/Tasks/).click();
  await tasks.open('Security approval', 'Sophie Huber');
  await tasks.decide('Approve');

  await app.actAs('Manager');
  await app.nav('Requests').click();
  const card = requests.card('Administrator in Customer CRM');
  await expect(card.locator('.status')).toHaveText('Active');
  await expect(card).toContainText('for Sophie Huber');
  await card.getByRole('link', { name: 'Grant lifecycle' }).click();
  await expect(page.locator('h1')).toContainText('Sophie Huber · Administrator in Customer CRM');
  await expect(page.locator('[data-element="Gw_wait"]')).toHaveClass(/here/);
});

test('rejecting needs a reason; the requester gets a mail with it', async ({ page }) => {
  const app = new FlowApp(page), requests = new Requests(page), tasks = new Tasks(page);
  await app.start();
  await app.actAs('Manager');
  await app.nav(/Tasks/).click();
  await tasks.open('Manager approval', 'Standard in Remote access VPN');
  await page.getByRole('radio', { name: 'Reject' }).check();
  await page.getByRole('button', { name: 'Complete task' }).click();
  await app.expectToast('Say why you reject the request.');
  await tasks.decide('Reject', 'Use the office network until the VPN rollout');
  await app.actAs('Employee');
  await app.nav('Requests').click();
  await expect(requests.card('Standard in Remote access VPN').locator('.status')).toHaveText('Rejected');
  await app.nav(/Mail/).click();
  await expect(page.locator('.mails li').first()).toContainText('Not granted: Standard in Remote access VPN');
  await expect(page.locator('.mails li').first()).toContainText('Use the office network until the VPN rollout');
});

test('LDAP outage: provisioning retries, becomes an incident, the administrator retries after the fix', async ({ page }) => {
  const app = new FlowApp(page), requests = new Requests(page), tasks = new Tasks(page);
  await app.start('/monitoring');
  await app.pauseClock();
  await page.getByRole('button', { name: 'LDAP server: up' }).click();
  await expect(page.getByRole('button', { name: 'LDAP server: down' })).toBeVisible();
  await app.actAs('Manager');
  await app.nav(/Tasks/).click();
  await tasks.open('Manager approval', 'Standard in Remote access VPN');
  await tasks.decide('Approve');
  await app.actAs('IT administrator'); // owns the VPN
  await app.nav(/Tasks/).click();
  await tasks.open('Application owner approval', 'Ferenc Oláh');
  await tasks.decide('Approve');
  await app.nav('Requests').click();
  await app.actAs('Employee');
  await expect(requests.card('Standard in Remote access VPN').locator('.status')).toHaveText('Retrying');
  await app.jump('Plus one hour', 1);
  await expect(requests.card('Standard in Remote access VPN').locator('.status')).toHaveText('Stuck');

  await app.actAs('IT administrator');
  await app.nav(/Processes/).click();
  await page.getByRole('tab', { name: 'Incidents' }).click();
  await page.getByRole('row', { name: /Standard in Remote access VPN/ }).getByRole('link').click();
  await expect(page.getByRole('alert')).toContainText('LDAP server ldap.aegis.example:636 is not reachable');
  await app.go('/monitoring');
  await page.getByRole('button', { name: 'LDAP server: down' }).click();
  await page.goBack();
  await page.getByRole('button', { name: 'Retry' }).click();
  await app.expectToast('Retried');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.intro')).toContainText('Completed – Access granted');
});

test('time travel: an undecided request expires after 7 days with reminders in between', async ({ page }) => {
  const app = new FlowApp(page), requests = new Requests(page);
  await app.start();
  await app.pauseClock();
  await app.jump('Plus seven days');
  await expect(requests.card('Standard in Remote access VPN').locator('.status')).toHaveText('Expired undecided');
  await app.actAs('Manager');
  await app.nav(/Mail/).click();
  await expect(page.locator('.mails li', { hasText: 'Reminder: Ferenc Oláh is waiting for your decision' })).toHaveCount(2);
});

test('the decision table can be tried out', async ({ page }) => {
  const app = new FlowApp(page);
  await app.start('/decisions');
  await page.getByLabel('Privileged role').check();
  await expect(page.getByTestId('dmn-result')).toHaveText('routing = {"managerApproval":true,"securityApproval":true,"validDays":30}');
  await expect(page.locator('tr.hit td.n')).toHaveText('1');
  await page.getByLabel('Privileged role').uncheck();
  await page.getByLabel('Requested by the manager').check();
  await expect(page.locator('tr.hit td.n')).toHaveText('6');
});

test('HR registers a joiner: onboarding starts one access request per default role', async ({ page }) => {
  const app = new FlowApp(page);
  await app.start();
  await app.actAs('HR');
  await app.nav('Joiners').click();
  await page.getByLabel('Name').fill('Lili Varga');
  await page.getByLabel('Team').selectOption('Data Engineering');
  await page.getByRole('button', { name: 'Register and start onboarding' }).click();
  await app.expectToast(/Lili Varga registered/);
  await page.getByRole('link', { name: 'Lili Varga' }).click();
  await expect(page.locator('[data-element="Call_defaultAccess"]')).toHaveClass(/here/);
  await expect(page.locator('.plain li')).toHaveCount(2);
});

test('works on a phone @mobile', async ({ page }) => {
  const app = new FlowApp(page);
  await app.start();
  await page.getByRole('button', { name: 'Menu' }).click();
  await app.nav('Processes').click();
  await expect(page.locator('h1')).toHaveText('Processes');
  await expect(page.locator('.bpmn')).toBeVisible();
});
