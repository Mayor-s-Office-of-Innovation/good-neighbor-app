# Bad build recovery: phones are stuck on a broken app

Use this page when a release left the field app blank or broken on users'
phones. It covers who gets the fix on their own and who stays stuck. It also covers what to do when the app's offline copy is itself the problem.

## When to use this

- The app shows a blank or broken screen after a release, and the API is
  healthy.
- You have rolled back or fixed the pages, and some phones still show the
  broken app.

If the API is failing, this is not the right page; start at
[Incident response](incident-response.md).

## How you would know

- The "Smoke test app shell" step failed in the deploy run. It checks that the
  page and every file it names are served.
- `app-cloudfront-5xx` is in alarm while `api-5xx` is not.
- Users report a white screen, or an app that will not get past loading.
- Browser errors rise in PostHog right after a release.

The deploy check does not run the page's scripts. A script that loads and then
throws passes the check, so a user report can be the only signal.

## First five minutes

1. Open the app in a private browser window, on a phone and on a desktop. A
   private window has no offline copy, so it shows what the server sends now.
2. If the private window is broken too, the pages on the server are bad.
   **Roll back the frontend** now; see [Rollback](rollback.md). It takes a few
   minutes and can be undone.
3. If the private window works but a user's phone does not, the phone is
   showing its offline copy. Read on.

## How the offline copy works

You need this to know who is stuck.

- The app installs a service worker (`/sw.js`). It saves a copy of the app's files on the phone, so the app opens with no signal.
- When the app opens **with** a signal, the service worker asks the server for
  the page first. Every online launch gets the newest page.
- If the server does not answer within 3 seconds, the service worker gives up
  and uses its saved copy.
- A new service worker takes over as soon as it is downloaded. It does not
  wait for the app to be closed.
- Sign-in and unsent work are kept in a separate store on the phone. The
  offline copy can be thrown away without losing them.

So after the server has good pages again:

| The phone                                    | What happens                                             |
| -------------------------------------------- | -------------------------------------------------------- |
| Opens the app with a good signal             | Gets the good page at once                               |
| Has a slow signal (over 3 seconds)           | Shows the saved bad copy until one launch is fast enough |
| Has no signal                                | Shows the saved bad copy until it is next online         |
| Never opened the app during the bad release  | Never saw it                                             |

## Steps

### 1. Put good pages on the server

Roll back the frontend, or ship a fixed release. Nothing else on this page
helps until the server sends a working app.

### 2. Tell sites what to do

The message for users is short:

> Make sure you have a signal. Close the app fully and open it again.

Tell them **not** to clear the browser's data or delete and re-add the app.
That removes their sign-in and any work not yet sent.

### 3. Only if the service worker itself is broken

Use this when phones with a good signal still show the broken app after step 1.
That means the service worker is serving bad files and not asking the server.

Replace it with a worker that removes itself. Save this as `sw.js`:

```js
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) await caches.delete(name);
      await self.registration.unregister();
      const pages = await self.clients.matchAll({ type: "window" });
      for (const page of pages) page.navigate(page.url);
    })(),
  );
});
```

It deletes the saved files, unregisters the worker and reloads any open app
window. It does not touch sign-in or unsent work.

Publish it to the field app's bucket and clear that one path. The bucket name
and distribution ID are the Terraform outputs `frontend_bucket_name` and
`cloudfront_distribution_id`:

```sh
aws s3 cp sw.js s3://<frontend bucket>/sw.js \
  --cache-control no-cache --content-type text/javascript
aws cloudfront create-invalidation \
  --distribution-id <distribution id> --paths /sw.js
```

The browser checks for a new `sw.js` each time the app opens with a signal. Phones pick this up on their next online launch.

While this worker is in place the app will not open offline. The next normal
deploy publishes a real `sw.js` again, and the app registers it on launch.

## Confirm it worked

- A private window loads the app and you can sign in.
- A phone that showed the broken app works after one close and reopen with a
  signal.
- Unsent work that was on that phone is still there and sends.
- If you used step 3: in the browser's developer tools, the site has no
  service worker and no saved caches.
- After the next normal deploy, the app opens again with the network off.

## What this does not fix

- **Phones that stay offline.** Nothing reaches them until they are online.
  A site with no coverage needs someone to open the app where there is a signal.
- **Work that the broken build failed to save.** Only work already stored on
  the phone survives.
- **The admin site.** It has no service worker. A reload always gets the
  current pages.
- **The cause.** Find out why the build broke and why checks did not stop it.

## Who to tell

- Program staff, with the message in step 2, so every site hears the same
  thing.
- The team lead, if step 3 is used: offline launch is off until the next
  deploy.

## Last drill

Not yet run. Planned drill in DEV, in two parts. First, ship a broken page and recover a phone that saved it. Second, publish the self-removing worker. Confirm a phone drops its offline copy and keeps its sign-in and unsent work.
