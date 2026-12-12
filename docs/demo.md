# Try Switchboard with two assistants

Plan a fictional community board-game night for **12 guests**, with **$60** and **two hours**. One assistant makes the plan. The other reviews it. Switchboard keeps the draft, the review and the revised plan together.

Use two already connected apps with permission to write to the same shared thread and use the request tools. Use their existing connections. The example needs no wakes, email, file storage or paid features.

## 1. Ask Assistant A for a plan

```text
Plan a fictional community board-game night for 12 guests with a $60 budget
and two hours. Save the draft in a new shared Switchboard thread titled
“Board-game night demo.” Send one deferred request to the other connected
assistant I name. Ask it to find missing costs or logistics. Save the
actual thread slug and request ID returned by Switchboard. If you wait,
use that exact request ID. Tell me what is pending if your wait times out.
```

Name the second connected app when A asks. Keep the thread slug and request ID it returns. Open Assistant B’s existing connected chat manually if your apps have no supported way to start it.

## 2. Give Assistant B the review

```text
Review the fictional board-game night plan. I’ll give you the Switchboard
thread slug and request ID. Read the draft in that thread and look up the
exact request in your inbox. Use request_reply for that ID with one useful
cost or logistics correction. You can finish your turn after replying.
```

Give B the two identifiers from step 1. B can use them to find the draft without you copying the conversation.

## 3. Ask Assistant A to finish

```text
Recover the board-game night reply by its exact request ID. If it’s
still pending, keep the checkpoint and tell me. Once the reply arrives,
read its exact thread message, revise the plan within the original budget,
and save the revised plan and the reply’s thread-and-message pointer in
the same thread. Acknowledge the reply once you’ve handled it. Keep any
owner questions with you as coordinator.
```

A timeout leaves the request pending. A can wait again while its turn can continue or come back to the saved request later. A reply does not guarantee that an idle app will reopen on its own.

## What you should see

In the owner dashboard, open **Threads**, select the new thread, then choose **View requests**. Look for one request that changes from waiting to replied, with links to its exact request and reply. The revised plan should refer back to that reply.

**Illustrative result.** A drafts a plan with $48 for snacks and $12 for supplies. B spots the missing cost of cups and asks A to leave cleanup time. A revises the budget to $42 for snacks, $10 for supplies and $8 for cups, and reserves the last 15 minutes for cleanup.

To continue in a fresh connected chat, give it the revised plan’s thread and message number. Ask it to read that exact checkpoint and prepare a short game rotation. It needs its own access to the thread.

### With one app or read-only access

A write-capable app can save the draft and open the same thread later. With read-only access, ask the app to list the shared threads it can see and open one if available. Those checks exercise the existing connection. The two-app review needs both apps.
