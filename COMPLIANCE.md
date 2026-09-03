# Compliance

Where llmpipe sits against Anthropic's terms, quoted verbatim, with the parts
that are measured separated from the parts that are judgement.

Not legal advice. Terms change and enforcement thresholds are not published.

## What is explicitly prohibited

From https://code.claude.com/docs/en/legal-and-compliance:

> Customers may not pay for, resell, or intermediate Claude usage on their end
> users' behalf. Each end user must authenticate with their own Anthropic API
> key, Claude subscription plan credentials...

> developers may not collect, store, or intermediate Claude.ai credentials or
> session tokens.

llmpipe touches none of these:

- **No end users.** One operator, their own subscription.
- **No credentials.** The gateway contains no authentication code at all; the
  CLI holds its own login. Nothing is collected, stored, or forwarded.
- **Unmodified binary.** It spawns the official `claude`, with flags.

The same page permits the shape this takes:

> Nor does it prevent an end user from signing in to the unmodified Claude Code
> binary with their own Claude subscription.

## What is genuinely grey

Consumer Terms §3 (https://www.anthropic.com/legal/consumer-terms) prohibits
access:

> to access the Services through automated or non-human means, whether through
> a bot, script, or otherwise

with the only exception being "via an Anthropic API Key". A launchd daemon
taking automated requests is automated means, by the plain text. That part does
not have a counter-argument.

What narrows it is the scoping sentence on the compliance page:

> Advertised usage limits for Pro and Max plans assume **ordinary, individual
> usage** of Claude Code **and the Agent SDK**.

The Agent SDK *is* programmatic invocation of Claude Code, and it is named as
covered. So driving the CLI from a program is not itself the line. The line is
scale and acting for others — whether it looks like one person using their own
subscription.

## Where this deployment sits

| factor | current | direction |
|---|---|---|
| users | 1 | permitted end |
| listen address | 127.0.0.1 | permitted end |
| credentials | held by the CLI, never touched | permitted end |
| binary | official, unmodified | permitted end |
| concurrency | capped at 4 | permitted end |
| invocation | resident daemon, automated requests | grey |

Anthropic reserves "the right to take measures to enforce these restrictions and
may do so without prior notice", so there is no warning to wait for.

## Billing attribution: measured, not assumed

Several third-party projects report a 400 reading *"Third-party apps now draw
from your extra usage, not your plan limits"*, and one traced the classifier to
firing on the **presence of tools** — which every llmpipe request carries, since
the client's tool definitions are forwarded.

Checked directly rather than inferred, via the endpoint those projects poll:

```
GET https://api.anthropic.com/api/oauth/usage
    authorization: Bearer <oat token>
    anthropic-beta: oauth-2025-04-20
```

```
before:  session 61%   weekly_all 8%
6 requests through llmpipe, 238,074 prompt tokens
after:   session 63%   weekly_all 8%
```

**Requests are billed to the plan.** The session window moved; nothing was
reclassified. `rate_limit_event` likewise still reports `five_hour` and
`seven_day` windows rather than an overage bucket.

Worth reading correctly: where that reclassification has happened to others, the
response was **a billing change, not enforcement**. That is a meaningful signal
about how this traffic is treated — commercially rather than punitively.

## Boundaries to hold

Each of these moves the deployment from the permitted end to the prohibited one,
and the first two are not judgement calls — they are written into the terms.

1. **Never change the listen address.** `0.0.0.0`, a tunnel, or a port forward
   turns individual use into a service for others.
2. **Never share it.** Another person's requests are "on their end users'
   behalf", which is the explicit red line.
3. **Keep concurrency low.** Four is defensible as one person working. Dozens
   is not "ordinary, individual usage".
4. **Watch for the extra-usage 400.** If it appears, the classifier has flagged
   the traffic. That is a cost change to re-evaluate, not a ban.
5. **Watch the quota header.** `x-llmpipe-quota` carries the utilization of both
   rolling windows on every response.

## The trade being made

The only way to remove this risk entirely is an API key — at which point llmpipe
has no purpose, since the official SDK or a router is faster, steadier and
cheaper per token. The project exists because a subscription is already paid
for. Cost and compliance certainty are opposed here, and the choice is to take
the cost saving while staying at the individual-use end of every factor above.
