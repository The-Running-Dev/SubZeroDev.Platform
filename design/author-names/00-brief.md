# Brief — Public author names and author search

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by Claude on 2026-12-25 from my choices that day: which
> deferred work to brief, and answers to questions put one at a time, each with a recommendation.
> The wording of each choice was Claude's. Anything not chosen by me is under *Assumptions and open
> questions*, labelled.

## Problem

I want members to see who published a pack, and to find packs by author. It is one of the items
under *Still deferred* in [`implementation-plan.md`](../../docs/docs/implementation-plan.md) §5.

## What we do instead today (and what it costs)

Search matches titles only, and nothing names an author.

## Who it is for

Signed-in members.

## Non-goals

## Definition of done

- Every pack a member can see shows its publisher's **account display name**, including packs
  published before this ships. Imported packs show mine.
- A member can **hide** their name.
- The existing search matches author names as well as titles, for packs and campaigns.
- Clicking a name opens an **author page** listing everything by that person.

## Narrowest useful version

## Environment

- Using the account display name reverses part of the
  [2026-12-23 decision](../state/decisions/2026-12-23-search-titles-only-public-authorship-is-deferred.md),
  which rejected it. That decision also records that the verified principal provides no public
  author attribution, so the design has to say where the name comes from.

## Lifespan

## Assumptions and open questions

- Assumed: lifespan is maintained for years, as for the G stages.
- Assumed: names are shown only to signed-in members, and each member sees only what G5's
  visibility rules already let them see, on the author page too.
- Assumed: a member who hides their name is shown with no author, cannot be found by it, and has no
  author page.
- Assumed: names are shown unless the member hides them.
- Open: what is shown for an account with no display name. An email address or sign-in username
  should not be assumed to be safe to show.
- Open: whether two members with the same display name need telling apart.
