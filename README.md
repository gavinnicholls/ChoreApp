# Family Bank (read-only bank view + chore list)

Shows each person's own Arvest account balance and transactions, plus a chore list. Parents can switch between family members. Nothing here can move money: when a chore is approved, a parent sends the payment in the Arvest app and taps Paid.

## Setup (on a computer with Node 20.6+)

1. `npm install`  (this now also installs `pg`, the database driver, so run it again after updating)
2. `npm run init` creates `.env`. Open it and paste your Plaid **client ID** and **Production secret** after the = signs.
3. `npm run link` then open http://localhost:8080 and connect Arvest. **Do this once only**; each link uses one of your 10 free Plaid connections, and removing one does not free the slot. The access token is saved into `.env` automatically.
4. `npm run accounts` lists every account with its id. Note which id belongs to whom.
5. Add people (you'll be asked for a passcode, 6+ characters):
   - `npm run adduser -- dad parent`
   - `npm run adduser -- emma child ACCOUNT_ID`
   - `npm run adduser -- sam child ACCOUNT_ID`
6. `npm start`, then open http://localhost:3000

## Chores (needs a free database)

Chores are saved in a Postgres database so they survive restarts. Neon has a free one.

1. Make a free account at neon.com, create a project, and copy its **connection string** (starts with `postgresql://`).
2. Add it as `DATABASE_URL` (a line in `.env` locally, an environment variable on Render). Treat it like a password.
3. Restart the app. The chore table is created automatically the first time it is used.

Without `DATABASE_URL` the bank view still works and the Chores tab says chores are not set up.

How chores work:
- A parent posts a chore with a name, pay, due date and time, optional step-by-step instructions (up to 1500 characters, line breaks kept), for either child or only one.
- To give the same chore to every child, pick **Each child (one each, full pay)** under Who can take it (it shows when there are two or more children). Each child gets their own copy with the full pay, and takes, finishes and is paid for it on their own. For a repeating chore, each child gets their own repeating chore, which can be edited or paused separately.
- Instructions show on the chore card under an Instructions bar; on a child's own claimed chores it starts open.
- A child taps **Take it**. The first tap wins. Each child can hold 3 at once (change with `MAX_ACTIVE_CHORES`).
- A child taps **Mark done**. The parent sees it under "Waiting for your review" and can **Approve** or **Send back** with a note.
- Approved chores show "Send $X to NAME in the Arvest app, then tap Paid." Tapping **Mark paid** closes it out.
- Parents can tap **Edit** on any chore until it is paid, to change the name, instructions, pay or due time. Who it is for can only change while nobody has taken it. If a child has it, they get a notice that it changed. A repeating chore's copy changes only that day; tap **Edit** under Repeating chores to change future days (today's copy follows if nobody has taken it yet).
- Parents can tap **Mark done** on an open, taken or expired chore, pick the child who did it, and it is approved right away with nothing for the child to tap. It is not marked paid: it waits under Pay with the others.
- Open chores that pass their due time expire the next time anyone opens the app. Parents can **Repost** them from the Recent list.
- Claimed chores past their due time show as overdue; the parent can approve, release, or cancel them.

Two-part chores (for example, take the trash out tonight and bring the empty can back tomorrow):
- In the new chore form, tick **Has a second part**, name it, and pick when it is due (after part 1). For a repeating chore, pick a time and **The next day** or **The same day**.
- The card shows both parts with their due times. The child taps **Part 1 done**, then later **Part 2 done**. Parents get a buzz after each.
- It goes to **Waiting for your review** only after part 2, and it is approved and paid once, as one chore, so it pays only after both parts.
- Once part 1 is done, the chore no longer counts toward the child's limit of chores at once, so they can take others while waiting to do part 2.
- **Send back** keeps part 1 done, so the child redoes part 2. **Release to list** starts it over. **Mark done** checks off both parts and approves it.
- **Edit** can add or remove the second part while the chore is open, or taken with part 1 not done yet. After that, the second part can still be renamed or moved, but not removed.
- There is no reminder when part 2 comes due (there is no timer on the server). Part 2 shows as overdue in red on the child's card once its time passes.
- The new columns are added automatically the first time the app opens after this update. Existing chores are unchanged and stay one-part.

Repeating chores:
- In the parent's form, change **How often** to Every day, Weekdays, or Pick days, then set when it **appears** and when it is **due by** (same day).
- There is no timer on Render's free plan. Instead, the day's copy is added the first time anyone opens the app after the appear time. A day can only ever get one copy, and nothing is added after the due time has passed.
- If nobody opens the app for a few days, nothing piles up: only today's copy is posted.
- Repeating chores are listed at the bottom of the parent's Chores tab, where they can be paused, resumed, or deleted. Deleting cancels copies nobody has taken yet.
- Times use `America/Chicago`. Set `TIMEZONE` (for example `America/New_York`) to change it.

Chores a child did on their own:
- A child fills in **I did something extra** (what they did, optional details). It goes straight to the parent's review list. The child cannot set a price.
- The parent enters the pay and taps **Approve** (it then follows the normal pay-in-Arvest steps), enters **0** to approve with no payment, or taps **Decline** with an optional note the child can see.
- A child can have 5 reports waiting at once (change with `MAX_PENDING_REPORTS`).
- The chore screen refreshes every 30 seconds while open.

Not built yet: push notifications, transaction notes.

## Cleanup charges

When a parent has to clean up after a child, the child pays that parent.
- On the Chores tab, a parent fills in **Cleanup charge**: what had to be cleaned up, who pays, the amount, who gets paid (starts on Mom), and an optional note. The child gets a notice.
- The charge comes out of the child's next chore pay. Under **Pay NAME**, the app works out how much goes to the parent who is owed and how much to send the child, and **Mark all paid** shows the amount to send. Older charges are paid first, and part of a charge can be paid.
- If a child owes more than they have earned, nothing is sent and the rest stays owed. The child's **chore balance** (pay waiting minus what they owe) shows below zero until they earn it back.
- **Time to clean it up** (optional): pick 5 minutes to 4 hours to give the child a chance to clean it up themselves. The child sees a countdown and an **I cleaned it up** button. A parent then taps **Looks good, remove charge** or **Not clean yet** under Cleanup timers (a parent can also remove it without the child tapping). If time runs out first, the charge is owed. Like expiring chores, this is checked whenever anyone opens the app, so there is no notice the moment time runs out.
- Parents can tap **Edit** on a charge until it is paid off or dropped, to change what was cleaned up, the amount, the note, or the timer (restart it, remove it, or give an owed charge a new timer). Who pays and who gets paid can change only while nothing has been paid toward it, and the amount can't go below what was already paid. The child gets a notice that it changed.
- Under **NAME owes**, a parent can tap **Paid off another way** (for example, the child sent it from their own account) or **Drop charge**.
- Nothing here moves money or changes the bank balance on the Bank tab. As with chores, the money moves in the Arvest app.
- The charges table is created automatically the first time the app opens after this update. Nothing in the existing chore table changes.

## Colors

Everyone can tap **Colors** at the top to pick an app color (8 choices) and Light, Dark or Auto. It is saved in the database under their name, so it follows them to any phone. When a parent views a child on the Bank tab, the app shows that child's colors. Money in and out stay green and red whatever color is picked. Signing out puts the phone back to blue. Needs `DATABASE_URL`.

## Notifications (optional, free)

Parents get a buzz when a child finishes a chore or reports one. Children get a buzz for new chores, for approval, when a chore is sent back, and when they are paid. Messages are one short sentence. No bank numbers are ever sent.

1. On your computer, in this folder, run `npm run vapid`. It prints three lines.
2. Put those three lines in `.env` (to test on your computer) and in Render's Environment page. Change `YOUR-EMAIL-HERE` to your real email. The private key is a secret, so never paste it in a chat or upload it to GitHub.
3. Upload the new files to GitHub and let Render redeploy.
4. On each phone, open the app, and on the Chores tab tap **Turn on**, then **Allow**. Tap **Send a test** to check.

Notes:
- On an iPhone, it only works from the Home Screen icon (Share, then Add to Home Screen), on iOS 16.4 or newer.
- Signing out turns notifications off on that phone. Sign in and tap Turn on again.
- A repeating chore that appears on its own does not send a notification. Notifications go out when something is done by a person.
- If the three settings are missing, the card does not show and nothing else changes.

## Safety
- `.env` holds your bank access. Never share it, commit it, or paste it anywhere.
- Children only ever receive their own account's data. Parents can view anyone's.
- Only parents can post, approve, pay, release, or cancel chores, and only parents can add, settle, or drop cleanup charges. Only children can claim or finish them, and only their own.
- Balances are cached 5 minutes and nothing bank-related is stored in the phone's cache.
- 5 wrong passcodes locks that name for 15 minutes (the count resets if the server restarts).
- If Arvest does not provide transactions to Plaid, the app still shows balances and says transactions are unavailable.

## Putting it on phones
Host it over HTTPS (set `NODE_ENV=production`), then on each phone open the address:
- Android (Chrome): menu > Add to Home screen / Install app.
- iPhone (Safari): Share > Add to Home Screen.
On a host with no saved disk (Render free), set these as host secrets instead of `.env`:
`PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`, `PLAID_ACCESS_TOKEN`, `SESSION_SECRET`, `DATABASE_URL`, and `USERS_JSON` (the contents of `data/users.json` on one line).
After uploading the new files to GitHub, Render redeploys on its own and installs `pg` during the build.
