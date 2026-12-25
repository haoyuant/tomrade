/*
 * Thanks to @ab2525. Their Workcheck proposal (#870, PR #879) is where this package comes from:
 * a digest of what changed since the last check, gathered with no model, every fact with an id
 * that changes only when what it describes does. The gathering here started as that PR's digest.ts.
 */
export { Digest, Digest as default, DigestConfig } from "./service.js";
export { AHEAD, MAX_FACTS, hasNews, type DigestFact, type DigestPosition, type DigestReading, type DigestSince, type DigestSource, type Fact } from "./facts.js";
export { renderDigest, type DigestMessage, type RenderOptions, type RenderProject } from "./render.js";
export { MAX_OFFERS, startOffers, type OfferLook, type StartOffer } from "./offers.js";
