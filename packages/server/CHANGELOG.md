# Changelog

## [1.33.1](https://github.com/pontivehq/pontkit/compare/server-v1.33.0...server-v1.33.1) (2026-12-19)


### Features

* **server:** every decision sends its call's digest, and a paid tool's transaction id can be its idempotency_key argument ([192b18f](https://github.com/pontivehq/pontkit/commit/192b18f683b53beaa185b9f6bf3ec5673918cb88))
* **server:** pontive.authz.filter() and ResourceFilter: a resource filter as SQL for Postgres, MySQL and SQLite ([f15ae2c](https://github.com/pontivehq/pontkit/commit/f15ae2c16fbba65384dca7d19aab228be5e0689a))
* **server:** pontive.transactions, the paid call's authorization at POST /v1/transactions/authorize ([66aef40](https://github.com/pontivehq/pontkit/commit/66aef40e918d23dc3ec8d1b35906a7eb092a9ee3))
* **server:** toPrisma, toDrizzle and toTypeOrm apply a resource filter in the ORM's own query ([0a455b1](https://github.com/pontivehq/pontkit/commit/0a455b199acc897781df1327999f337bcf28b298))


### Bug Fixes

* **deps:** the Prisma test harness takes effect 3.22.6, past its Schema.TemplateLiteral ReDoS ([e5c7dd4](https://github.com/pontivehq/pontkit/commit/e5c7dd47b9447bf3cc8cef0d642f0f3a6bbfa9b8))
* **management:** regenerate from management-api 585a479, an app's connections and a user's connected accounts ([0640512](https://github.com/pontivehq/pontkit/commit/06405125c1dcc49a28ab89c46b12dbaa19342d0d))
* **management:** regenerate from management-api b36f5f5, the default app is a setting and actor totals are a search ([8c0259b](https://github.com/pontivehq/pontkit/commit/8c0259bea4df6b8ab673b31e5c4e1c6c1aeb1d1e))
* **react:** PontiveProvider, and the sign-in and sign-up pages default to /login and /signup ([d7bfd5f](https://github.com/pontivehq/pontkit/commit/d7bfd5fe2bfc22a1e2280624267e503db3e61664))
* **server:** @pontive/server/express, and sign-out lands on the home page ([cebcd1e](https://github.com/pontivehq/pontkit/commit/cebcd1ecd9f976d848634f3a98325740c74c86ba))
* **server:** a catalog template reference's key is required, from management-api v1.180.4 ([328cb84](https://github.com/pontivehq/pontkit/commit/328cb84bc01441ff5b7e6ce5885be346d50821df))
* **server:** a check by token and a decision name the API the token was verified for ([71c51fb](https://github.com/pontivehq/pontkit/commit/71c51fbafe43b2c1c519a7354ec0e8a4ea13d613))
* **server:** a failed hosted sign-in lands on the SDK's error page, not a /login the app doesn't have ([01402ae](https://github.com/pontivehq/pontkit/commit/01402aea4a889034e41d5a65691fa61c0f6b3888))
* **server:** a paid MCP tool's session fallback transaction id hashes the session id ([09f3951](https://github.com/pontivehq/pontkit/commit/09f39512a353e5ff73e56c50bed01b5fff4e0c4b))
* **server:** EffectiveAtBeforeRatesError, and the docs import a catalog template by reference ([9731117](https://github.com/pontivehq/pontkit/commit/9731117fa51481f8057f27c59c7cc965d72844b6))
* **server:** no error's text reaches a paid call's caller ([9466465](https://github.com/pontivehq/pontkit/commit/94664658f918191e7cae4e6b16dc0c033d38f225))
* **server:** regenerate from management-api bf64181 and platform-management-api dab8e22 ([0703cd4](https://github.com/pontivehq/pontkit/commit/0703cd46b33c7a613dd5dfc4dcb6a0fdedd72d03))
* **server:** regenerate from management-api ef116f5 and platform-management-api v1.69.9, a third-party client is a connected app ([94ff72f](https://github.com/pontivehq/pontkit/commit/94ff72f2c4d3baa86597af7e5608452c922da61c))
* **server:** regenerate from management-api v1.180.8 and platform-management-api v1.69.1, the instance's powered_by_badge ([85e9290](https://github.com/pontivehq/pontkit/commit/85e9290360be354af069ea86f23986536f8dfc66))
* **server:** regenerate from platform-management-api 96d5a47, a workspace has no slug ([fce7edc](https://github.com/pontivehq/pontkit/commit/fce7edc57d8f8bbe2782cc655e95590e6e416298))
* **server:** ResourceFilter.explain refuses ancestors given as a string, and the README's identify_by is the object the API takes ([45d3dbb](https://github.com/pontivehq/pontkit/commit/45d3dbb0adbcecb70b4a65183b0347c269d0b83b))
* **server:** sign in for an API of the app's own, so the session's access token calls it ([8b3d3e1](https://github.com/pontivehq/pontkit/commit/8b3d3e18f152d22b421dbb3b4224fd6d80c5dcb7))
* **server:** the login route forwards invite_token to /authorize ([316a7be](https://github.com/pontivehq/pontkit/commit/316a7bead53cedb0bd479dfdb1d2e4d3a72e7a07))
* **server:** the management client from management-api 25cb80d, a decision's audience and call_digest, and the two replay codes ([4e50890](https://github.com/pontivehq/pontkit/commit/4e5089003a22f47dcccd37e4996d0c35d78dbb0f))
* **server:** the management client from management-api v1.180.1, whose sign-up fields are login_ids ([dd9c88e](https://github.com/pontivehq/pontkit/commit/dd9c88ea28cc6e2861b9968cb36ac85f2ead760c))
* **server:** the management client from management-api v1.180.3, a catalog template imported by reference ([7b0ce6f](https://github.com/pontivehq/pontkit/commit/7b0ce6f304f931ccab0d6eeb61f048ab88c065c5))

## [1.33.0](https://github.com/pontivehq/pontkit/compare/server-v1.33.29...server-v1.33.0) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.29](https://github.com/pontivehq/pontkit/compare/server-v1.33.28...server-v1.33.29) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.28](https://github.com/pontivehq/pontkit/compare/server-v1.33.27...server-v1.33.28) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.27](https://github.com/pontivehq/pontkit/compare/server-v1.33.26...server-v1.33.27) (2026-12-19)


### Bug Fixes

* **management:** regenerate from management-api 585a479, an app's connections and a user's connected accounts ([0640512](https://github.com/pontivehq/pontkit/commit/06405125c1dcc49a28ab89c46b12dbaa19342d0d))

## [1.33.26](https://github.com/pontivehq/pontkit/compare/server-v1.33.25...server-v1.33.26) (2026-12-19)


### Bug Fixes

* **management:** regenerate from management-api b36f5f5, the default app is a setting and actor totals are a search ([8c0259b](https://github.com/pontivehq/pontkit/commit/8c0259bea4df6b8ab673b31e5c4e1c6c1aeb1d1e))

## [1.33.25](https://github.com/pontivehq/pontkit/compare/server-v1.33.24...server-v1.33.25) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.24](https://github.com/pontivehq/pontkit/compare/server-v1.33.23...server-v1.33.24) (2026-12-19)


### Bug Fixes

* **server:** the login route forwards invite_token to /authorize ([316a7be](https://github.com/pontivehq/pontkit/commit/316a7bead53cedb0bd479dfdb1d2e4d3a72e7a07))

## [1.33.23](https://github.com/pontivehq/pontkit/compare/server-v1.33.22...server-v1.33.23) (2026-12-19)


### Bug Fixes

* **deps:** the Prisma test harness takes effect 3.22.6, past its Schema.TemplateLiteral ReDoS ([e5c7dd4](https://github.com/pontivehq/pontkit/commit/e5c7dd47b9447bf3cc8cef0d642f0f3a6bbfa9b8))

## [1.33.22](https://github.com/pontivehq/pontkit/compare/server-v1.33.21...server-v1.33.22) (2026-12-19)


### Features

* **server:** toPrisma, toDrizzle and toTypeOrm apply a resource filter in the ORM's own query ([0a455b1](https://github.com/pontivehq/pontkit/commit/0a455b199acc897781df1327999f337bcf28b298))

## [1.33.21](https://github.com/pontivehq/pontkit/compare/server-v1.33.20...server-v1.33.21) (2026-12-19)


### Bug Fixes

* **server:** regenerate from management-api bf64181 and platform-management-api dab8e22 ([0703cd4](https://github.com/pontivehq/pontkit/commit/0703cd46b33c7a613dd5dfc4dcb6a0fdedd72d03))

## [1.33.20](https://github.com/revotech-group/pontkit/compare/server-v1.33.19...server-v1.33.20) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.19](https://github.com/revotech-group/pontkit/compare/server-v1.33.18...server-v1.33.19) (2026-12-19)


### Bug Fixes

* **server:** ResourceFilter.explain refuses ancestors given as a string, and the README's identify_by is the object the API takes ([45d3dbb](https://github.com/revotech-group/pontkit/commit/45d3dbb0adbcecb70b4a65183b0347c269d0b83b))

## [1.33.18](https://github.com/revotech-group/pontkit/compare/server-v1.33.17...server-v1.33.18) (2026-12-19)


### Features

* **server:** pontive.authz.filter() and ResourceFilter: a resource filter as SQL for Postgres, MySQL and SQLite ([f15ae2c](https://github.com/revotech-group/pontkit/commit/f15ae2c16fbba65384dca7d19aab228be5e0689a))

## [1.33.17](https://github.com/revotech-group/pontkit/compare/server-v1.33.16...server-v1.33.17) (2026-12-19)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.16](https://github.com/revotech-group/pontkit/compare/server-v1.33.15...server-v1.33.16) (2026-12-19)


### Bug Fixes

* **server:** a failed hosted sign-in lands on the SDK's error page, not a /login the app doesn't have ([01402ae](https://github.com/revotech-group/pontkit/commit/01402aea4a889034e41d5a65691fa61c0f6b3888))
* **server:** regenerate from management-api ef116f5 and platform-management-api v1.69.9, a third-party client is a connected app ([94ff72f](https://github.com/revotech-group/pontkit/commit/94ff72f2c4d3baa86597af7e5608452c922da61c))

## [1.33.15](https://github.com/revotech-group/pontkit/compare/server-v1.33.14...server-v1.33.15) (2026-12-19)


### Bug Fixes

* **server:** no error's text reaches a paid call's caller ([9466465](https://github.com/revotech-group/pontkit/commit/94664658f918191e7cae4e6b16dc0c033d38f225))

## [1.33.14](https://github.com/revotech-group/pontkit/compare/server-v1.33.13...server-v1.33.14) (2026-12-19)


### Features

* **server:** pontive.transactions, the paid call's authorization at POST /v1/transactions/authorize ([66aef40](https://github.com/revotech-group/pontkit/commit/66aef40e918d23dc3ec8d1b35906a7eb092a9ee3))


### Bug Fixes

* **react:** PontiveProvider, and the sign-in and sign-up pages default to /login and /signup ([d7bfd5f](https://github.com/revotech-group/pontkit/commit/d7bfd5fe2bfc22a1e2280624267e503db3e61664))

## [1.33.13](https://github.com/revotech-group/pontkit/compare/server-v1.33.12...server-v1.33.13) (2026-12-18)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.12](https://github.com/revotech-group/pontkit/compare/server-v1.33.11...server-v1.33.12) (2026-12-18)


### Bug Fixes

* **server:** sign in for an API of the app's own, so the session's access token calls it ([8b3d3e1](https://github.com/revotech-group/pontkit/commit/8b3d3e18f152d22b421dbb3b4224fd6d80c5dcb7))

## [1.33.11](https://github.com/revotech-group/pontkit/compare/server-v1.33.10...server-v1.33.11) (2026-12-18)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.10](https://github.com/revotech-group/pontkit/compare/server-v1.33.9...server-v1.33.10) (2026-12-18)


### Bug Fixes

* **server:** @pontive/server/express, and sign-out lands on the home page ([cebcd1e](https://github.com/revotech-group/pontkit/commit/cebcd1ecd9f976d848634f3a98325740c74c86ba))

## [1.33.9](https://github.com/revotech-group/pontkit/compare/server-v1.33.8...server-v1.33.9) (2026-12-18)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.8](https://github.com/revotech-group/pontkit/compare/server-v1.33.7...server-v1.33.8) (2026-12-18)


### Bug Fixes

* **server:** regenerate from platform-management-api 96d5a47, a workspace has no slug ([fce7edc](https://github.com/revotech-group/pontkit/commit/fce7edc57d8f8bbe2782cc655e95590e6e416298))

## [1.33.7](https://github.com/revotech-group/pontkit/compare/server-v1.33.6...server-v1.33.7) (2026-12-17)


### Bug Fixes

* **server:** regenerate from management-api v1.180.8 and platform-management-api v1.69.1, the instance's powered_by_badge ([85e9290](https://github.com/revotech-group/pontkit/commit/85e9290360be354af069ea86f23986536f8dfc66))

## [1.33.6](https://github.com/revotech-group/pontkit/compare/server-v1.33.5...server-v1.33.6) (2026-12-17)


### Bug Fixes

* **server:** a paid MCP tool's session fallback transaction id hashes the session id ([09f3951](https://github.com/revotech-group/pontkit/commit/09f39512a353e5ff73e56c50bed01b5fff4e0c4b))

## [1.33.5](https://github.com/revotech-group/pontkit/compare/server-v1.33.4...server-v1.33.5) (2026-12-17)


### Features

* **server:** every decision sends its call's digest, and a paid tool's transaction id can be its idempotency_key argument ([192b18f](https://github.com/revotech-group/pontkit/commit/192b18f683b53beaa185b9f6bf3ec5673918cb88))


### Bug Fixes

* **server:** a check by token and a decision name the API the token was verified for ([71c51fb](https://github.com/revotech-group/pontkit/commit/71c51fbafe43b2c1c519a7354ec0e8a4ea13d613))
* **server:** the management client from management-api 25cb80d, a decision's audience and call_digest, and the two replay codes ([4e50890](https://github.com/revotech-group/pontkit/commit/4e5089003a22f47dcccd37e4996d0c35d78dbb0f))

## [1.33.4](https://github.com/revotech-group/pontkit/compare/server-v1.33.3...server-v1.33.4) (2026-12-17)


### Bug Fixes

* **server:** a catalog template reference's key is required, from management-api v1.180.4 ([328cb84](https://github.com/revotech-group/pontkit/commit/328cb84bc01441ff5b7e6ce5885be346d50821df))

## [1.33.3](https://github.com/revotech-group/pontkit/compare/server-v1.33.2...server-v1.33.3) (2026-12-17)


### Bug Fixes

* **server:** EffectiveAtBeforeRatesError, and the docs import a catalog template by reference ([9731117](https://github.com/revotech-group/pontkit/commit/9731117fa51481f8057f27c59c7cc965d72844b6))
* **server:** the management client from management-api v1.180.3, a catalog template imported by reference ([7b0ce6f](https://github.com/revotech-group/pontkit/commit/7b0ce6f304f931ccab0d6eeb61f048ab88c065c5))

## [1.33.2](https://github.com/revotech-group/pontkit/compare/server-v1.33.1...server-v1.33.2) (2026-12-17)


### Bug Fixes

* **server:** the management client from management-api v1.180.1, whose sign-up fields are login_ids ([dd9c88e](https://github.com/revotech-group/pontkit/commit/dd9c88ea28cc6e2861b9968cb36ac85f2ead760c))

## [1.33.1](https://github.com/revotech-group/pontkit/compare/server-v1.33.0...server-v1.33.1) (2026-12-17)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.33.0](https://github.com/revotech-group/pontkit/compare/server-v3.22.1...server-v1.33.0) (2026-12-16)


### Miscellaneous Chores

* release 1.33.0 ([003ed78](https://github.com/revotech-group/pontkit/commit/003ed785d1ff39e3c3bb1bc1813955bb6a22701e))

## [3.22.1](https://github.com/revotech-group/pontkit/compare/server-v3.22.0...server-v3.22.1) (2026-12-16)


### Bug Fixes

* **server:** a late write releases the hold a lost answer left, once every line is recorded ([67f89e8](https://github.com/revotech-group/pontkit/commit/67f89e843f0d15417d1c72b04f60ef451cea0e55))

## [3.22.0](https://github.com/revotech-group/pontkit/compare/server-v3.21.3...server-v3.22.0) (2026-12-16)


### Features

* **server:** the agents quantity mode, installed-agent limits and InstalledAgentLimitReachedError ([fc23980](https://github.com/revotech-group/pontkit/commit/fc239807698e253ab905ae985905a14d0336e45d))
* **server:** the agents quantity mode, installed-agent limits, catalog templates and record-only consume, regenerated from pontive-sdk-gen 8c33e63 ([d3cec03](https://github.com/revotech-group/pontkit/commit/d3cec034480fd3b530809290f48cf6432a2f3254))
* **server:** the late write after a billing outage is billing's record-only consume ([04c24e0](https://github.com/revotech-group/pontkit/commit/04c24e0c51befe1094824cbe43f6c90cad7de785))

## [3.21.3](https://github.com/revotech-group/pontkit/compare/server-v3.21.2...server-v3.21.3) (2026-12-16)


### Bug Fixes

* **server:** the call marker goes on the settle line that records over held line 1 ([409486b](https://github.com/revotech-group/pontkit/commit/409486b8264ff1c3b469ee675e8dc53660f98768))

## [3.21.2](https://github.com/revotech-group/pontkit/compare/server-v3.21.1...server-v3.21.2) (2026-12-16)


### Bug Fixes

* **server:** the metered client marks one event per call with call: true ([6750ad9](https://github.com/revotech-group/pontkit/commit/6750ad921acc7293efbb52aa81829ca2fd763c8e))

## [3.21.1](https://github.com/revotech-group/pontkit/compare/server-v3.21.0...server-v3.21.1) (2026-12-16)


### Bug Fixes

* **server:** the metered client takes the catalog's key prefix ([01db48a](https://github.com/revotech-group/pontkit/commit/01db48a86768a15e44cfeae50728d96aad5d4151))

## [3.21.0](https://github.com/revotech-group/pontkit/compare/server-v3.20.0...server-v3.21.0) (2026-12-16)


### Features

* **server:** pontive.ai, the metered LLM client, and @pontive/server/ai ([cee75a9](https://github.com/revotech-group/pontkit/commit/cee75a947d312c4c644e781164b0feb5f3355aaa))
* **server:** read the OpenAI and Anthropic wire formats for metering ([59290f1](https://github.com/revotech-group/pontkit/commit/59290f17a9c09492639727edf8fa0630535ef71b))

## [3.20.0](https://github.com/revotech-group/pontkit/compare/server-v3.19.0...server-v3.20.0) (2026-12-16)


### Features

* **server:** decisions, billing holds and access explanation, regenerated from pontive-sdk-gen cfcbbf4 ([e60e47d](https://github.com/revotech-group/pontkit/commit/e60e47d331ed3883496d156ef12f6f1c612f724f))
* **server:** Express and MCP adapters hold a paid call to one decision ([5853051](https://github.com/revotech-group/pontkit/commit/5853051dd463937b733cf6880e70768373a14b41))
* **server:** fromToken checks and consumes by subject, and remembers each feature's on_unavailable ([a982b86](https://github.com/revotech-group/pontkit/commit/a982b86eda3510fcad5021328b9abd1e04a4c666))
* **server:** pontive.decisions.requireAndConsume and requireAndHold ([0d31413](https://github.com/revotech-group/pontkit/commit/0d31413c12db8eb227637fbcd87932403f5a1c06))
* **server:** the authorization client tests scopes before it asks ([2862ba9](https://github.com/revotech-group/pontkit/commit/2862ba94cfc80f4ff205f837e06d567c095604bb))

## [3.19.0](https://github.com/revotech-group/pontkit/compare/server-v3.18.1...server-v3.19.0) (2026-12-16)


### Features

* **server:** an API's backend service account, and an app update merges each config section, regenerated from pontive-sdk-gen 140c438 ([ab0f1fc](https://github.com/revotech-group/pontkit/commit/ab0f1fc059e33fc05a8c9d0fd93f93cafa686413))

## [3.18.1](https://github.com/revotech-group/pontkit/compare/server-v3.18.0...server-v3.18.1) (2026-12-15)


### Bug Fixes

* **server:** a field the API may answer null, or lets you set to null, is typed T | null, regenerated from pontive-sdk-gen 95734e7 ([96f7c26](https://github.com/revotech-group/pontkit/commit/96f7c2687ef956f29bcac5a3c2242e78edfc7ce5))
* **server:** a request field is typed T | null only where null clears it, regenerated from pontive-sdk-gen f82447b ([aef75ac](https://github.com/revotech-group/pontkit/commit/aef75ac2f08b8686fbe38e33a0ac7a96542e794c))

## [3.18.0](https://github.com/revotech-group/pontkit/compare/server-v3.17.0...server-v3.18.0) (2026-12-15)


### Features

* **server:** the signed-in widgets draw their tokens from the app's server in server mode ([f46f3a4](https://github.com/revotech-group/pontkit/commit/f46f3a41fea34720ff297cf2eafa3bf8f83d0a91))

## [3.17.0](https://github.com/revotech-group/pontkit/compare/server-v3.16.0...server-v3.17.0) (2026-12-15)


### Features

* **server:** actor limits' refusals as typed errors, and an actor limit's denial typed on check and consume ([af20037](https://github.com/revotech-group/pontkit/commit/af20037c516ef6e7d611941e1b7e9de5c0a95ca8))

## [3.16.0](https://github.com/revotech-group/pontkit/compare/server-v3.15.0...server-v3.16.0) (2026-12-15)


### Features

* actor limits and the Last used badge setting, regenerated from management-api 451cd2b ([718a1fb](https://github.com/revotech-group/pontkit/commit/718a1fbdb60ae6cc3441f09af11f8a6563de2732))

## [3.15.0](https://github.com/revotech-group/pontkit/compare/server-v3.14.2...server-v3.15.0) (2026-12-15)


### Features

* **server:** the page arrives with the instance's runtime config, and names the kit's files in its head ([54f3c9c](https://github.com/revotech-group/pontkit/commit/54f3c9cc55f2048ed253eecfcb83a38467aa1b45))

## [3.14.2](https://github.com/revotech-group/pontkit/compare/server-v3.14.1...server-v3.14.2) (2026-12-15)


### Bug Fixes

* **server:** PontivePlatform mints usage_ingest and usage_consume secret keys ([d496358](https://github.com/revotech-group/pontkit/commit/d496358cddf1b2fcd63d2d2936a43d3d15cec2d4))

## [3.14.1](https://github.com/revotech-group/pontkit/compare/server-v3.14.0...server-v3.14.1) (2026-12-15)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.14.0](https://github.com/revotech-group/pontkit/compare/server-v3.13.0...server-v3.14.0) (2026-12-15)


### Features

* **server:** keyless mode and pontive init take a tenancy mode, tenancyMode or PONTIVE_TENANCY_MODE ([0833603](https://github.com/revotech-group/pontkit/commit/08336034ec013a1930213c99f11681d9705fda0f))
* **server:** one browser can have several sign-ins pending at once, each completed by its own state ([d9704f7](https://github.com/revotech-group/pontkit/commit/d9704f7e45bd57cc32d2e095c2f1c93a9def3b77))
* **server:** PontivePlatform previews and upgrades a project to b2b, with typed refusals ([b4008ba](https://github.com/revotech-group/pontkit/commit/b4008ba75e2845408806937bf72e1479d16ac2c9))

## [3.13.0](https://github.com/revotech-group/pontkit/compare/server-v3.12.0...server-v3.13.0) (2026-12-15)


### Features

* **server:** the management client has no user billing subject ([0cc04e9](https://github.com/revotech-group/pontkit/commit/0cc04e9fe05dd4db33dbb781ed85337638aac859))

## [3.12.0](https://github.com/revotech-group/pontkit/compare/server-v3.11.0...server-v3.12.0) (2026-12-15)


### Features

* **server:** the sign-in and sign-up pages arrive with their first screen: the middleware starts the flow with a browser's page load (pontive-spec 52 §14.3) ([3dcf112](https://github.com/revotech-group/pontkit/commit/3dcf1120a8e91836a2bde548cd3222e21f920894))

## [3.11.0](https://github.com/revotech-group/pontkit/compare/server-v3.10.0...server-v3.11.0) (2026-12-14)


### Features

* **server:** a server-mode flow starts with one request: the SDK's route binds the start to an authorization request it pushes (pontive-spec 52 §14.2) ([5cb2530](https://github.com/revotech-group/pontkit/commit/5cb25306b29f9243b51200a8b496c5468f988d8c))

## [3.10.0](https://github.com/revotech-group/pontkit/compare/server-v3.9.0...server-v3.10.0) (2026-12-14)


### Features

* the principal reads third_party_client as thirdPartyClient ([253b472](https://github.com/revotech-group/pontkit/commit/253b472f8c0512f15b56bfef7109731a47166d38))
* the user's address, vouched for with the app's credentials, through the frontend API route ([73c0a91](https://github.com/revotech-group/pontkit/commit/73c0a91c202337c33bfaf6142c47997b5125b1c7))
* usage.fromToken, usage.track and entitlements.fromToken ([753b318](https://github.com/revotech-group/pontkit/commit/753b318e6369a950e579c95eaa33458e6d8d75c4))

## [3.9.0](https://github.com/revotech-group/pontkit/compare/server-v3.8.0...server-v3.9.0) (2026-12-14)


### Features

* usage attribution on ingest, check and consume, and the paying Customer lookup, regenerated from management-api b7fe2e2 ([0eeabad](https://github.com/revotech-group/pontkit/commit/0eeabad0d2851a03edba3b327540c5079614d421))

## [3.8.0](https://github.com/revotech-group/pontkit/compare/server-v3.7.3...server-v3.8.0) (2026-12-10)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.7.3](https://github.com/revotech-group/pontkit/compare/server-v3.7.2...server-v3.7.3) (2026-12-10)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.7.2](https://github.com/revotech-group/pontkit/compare/server-v3.7.1...server-v3.7.2) (2026-12-10)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.7.1](https://github.com/revotech-group/pontkit/compare/server-v3.7.0...server-v3.7.1) (2026-12-10)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.7.0](https://github.com/revotech-group/pontkit/compare/server-v3.6.0...server-v3.7.0) (2026-12-10)


### Features

* **server:** a confidential app's widgets sign in on its pages with nothing to set up ([ac2a05d](https://github.com/revotech-group/pontkit/commit/ac2a05d3f11facfadeac507310e92f34605b8eaf))
* **server:** embedded sign-in for confidential apps ([e3b34bc](https://github.com/revotech-group/pontkit/commit/e3b34bce5ca7f3a0567b8e51c2951c597ef3d83c))

## [3.6.0](https://github.com/revotech-group/pontkit/compare/server-v3.5.0...server-v3.6.0) (2026-12-10)


### Features

* approval rules take callers, agent_ids and acting, regenerated from management-api aba2388 ([ac5f06b](https://github.com/revotech-group/pontkit/commit/ac5f06b9802feee922304e8c143c4fcf3db89819))

## [3.5.0](https://github.com/revotech-group/pontkit/compare/server-v3.4.1...server-v3.5.0) (2026-12-10)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.4.1](https://github.com/revotech-group/pontkit/compare/server-v3.4.0...server-v3.4.1) (2026-12-09)


### Bug Fixes

* **server:** approval gates fail closed as approval_unavailable when Pontive cannot be asked ([b34e7de](https://github.com/revotech-group/pontkit/commit/b34e7deb0ff7cdb105e5d01d3af3e989ef824ba4))

## [3.4.0](https://github.com/revotech-group/pontkit/compare/server-v3.3.0...server-v3.4.0) (2026-12-09)


### Features

* management clients for approval rules and requests, make-default, and billing alerts, coupons and package migrations ([a53de1b](https://github.com/revotech-group/pontkit/commit/a53de1bffbe593d02b1a3488eeade75b5860e386))

## [3.3.0](https://github.com/revotech-group/pontkit/compare/server-v3.2.0...server-v3.3.0) (2026-12-09)


### Features

* **server:** agent approvals, the approval-required answer, tool and permission gates, and CIBA requestApproval ([736c31c](https://github.com/revotech-group/pontkit/commit/736c31c9c4cbb99bd2daecdd1ebdc775494556cd))
* **server:** approval gates at the HTTP layer by default, root permission checks and gated items left out ([530ed62](https://github.com/revotech-group/pontkit/commit/530ed622e4446c44ccd4b0b7e55c20837c23ff9b))

## [3.2.0](https://github.com/revotech-group/pontkit/compare/server-v3.1.0...server-v3.2.0) (2026-12-07)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.1.0](https://github.com/revotech-group/pontkit/compare/server-v3.0.0...server-v3.1.0) (2026-12-06)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [3.0.0](https://github.com/revotech-group/pontkit/compare/server-v2.0.0...server-v3.0.0) (2026-12-06)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [2.0.0](https://github.com/revotech-group/pontkit/compare/server-v1.32.0...server-v2.0.0) (2026-12-06)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.32.0](https://github.com/revotech-group/pontkit/compare/server-v1.31.0...server-v1.32.0) (2026-12-06)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.31.0](https://github.com/revotech-group/pontkit/compare/server-v1.30.0...server-v1.31.0) (2026-12-05)


### Features

* **server:** a token's subject is user_, sa_ or agt_, and ids take the pontive-spec 50 prefixes ([8fdfc99](https://github.com/revotech-group/pontkit/commit/8fdfc9913d306cb44e447205ab4d2e9c5b4966df))


### Bug Fixes

* **management:** an invoice's test flag reads true in a sandbox instance ([8651003](https://github.com/revotech-group/pontkit/commit/8651003a364d00113fe23f35273e524f36e1b622))

## [1.30.0](https://github.com/revotech-group/pontkit/compare/server-v1.29.4...server-v1.30.0) (2026-12-04)


### Features

* **server:** the platform client regenerated for the sandbox environment and the workspace audit log ([addbd2f](https://github.com/revotech-group/pontkit/commit/addbd2ff0c5da66e63c00fe5ff919d02a0233c56))

## [1.29.4](https://github.com/revotech-group/pontkit/compare/server-v1.29.3...server-v1.29.4) (2026-12-04)


### Bug Fixes

* **server:** read the region from the sandbox and production secret key shapes ([47c2edc](https://github.com/revotech-group/pontkit/commit/47c2edc550b99c3ae1f8e46d2cdb887bacebdfe7))

## [1.29.3](https://github.com/revotech-group/pontkit/compare/server-v1.29.2...server-v1.29.3) (2026-12-04)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.29.2](https://github.com/revotech-group/pontkit/compare/server-v1.29.1...server-v1.29.2) (2026-12-04)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.29.1](https://github.com/revotech-group/pontkit/compare/server-v1.29.0...server-v1.29.1) (2026-12-04)


### Bug Fixes

* **server:** billing event names carry no billing. prefix in the generated docs ([b1685e2](https://github.com/revotech-group/pontkit/commit/b1685e2f3c54f8871399caf6deac792663b58754))

## [1.29.0](https://github.com/revotech-group/pontkit/compare/server-v1.28.0...server-v1.29.0) (2026-12-04)


### Features

* **server:** the login ID policy is authn.loginIdPolicy ([37c5330](https://github.com/revotech-group/pontkit/commit/37c533057bf9503a7fe5eae914f12cfc3de00c16))

## [1.28.0](https://github.com/revotech-group/pontkit/compare/server-v1.27.0...server-v1.28.0) (2026-12-04)


### Features

* **server:** the platform API client, PontivePlatform ([76ebe70](https://github.com/revotech-group/pontkit/commit/76ebe70fac642a24bd8b65526f03d5d83a38f84b))

## [1.27.0](https://github.com/revotech-group/pontkit/compare/server-v1.26.0...server-v1.27.0) (2026-12-04)


### Features

* **server:** the Customer's access replaces the subject state ([be99770](https://github.com/revotech-group/pontkit/commit/be997706fa9a2b2d487a8bd7bb1f6e8be949d6cf))

## [1.26.0](https://github.com/revotech-group/pontkit/compare/server-v1.25.0...server-v1.26.0) (2026-12-04)


### Features

* **server:** billing currencies and the end customer's customers are paged lists ([de183da](https://github.com/revotech-group/pontkit/commit/de183da16f8b80236b1e5d0ab497bc0cbff0ef19))

## [1.25.0](https://github.com/revotech-group/pontkit/compare/server-v1.24.0...server-v1.25.0) (2026-12-04)


### Features

* **server:** billing's management methods take and return typed objects ([de4252d](https://github.com/revotech-group/pontkit/commit/de4252d10d40066d296cb28de5abb1bdeb6d1707))

## [1.24.0](https://github.com/revotech-group/pontkit/compare/server-v1.23.1...server-v1.24.0) (2026-12-03)


### Features

* **server:** the management API client, new Pontive with a secret key ([e933cf7](https://github.com/revotech-group/pontkit/commit/e933cf7fbc5e256976c3c49b48c2fd88dc71b55c))


### Bug Fixes

* **server:** the signed-in user's routes are called on the instance's auth domain ([c37f9de](https://github.com/revotech-group/pontkit/commit/c37f9ded58ac073845b375bfa968df4d5718a4a8))

## [1.23.1](https://github.com/revotech-group/pontkit/compare/server-v1.23.0...server-v1.23.1) (2026-12-03)


### Miscellaneous Chores

* **server:** Synchronize pontkit versions

## [1.23.0](https://github.com/revotech-group/pontkit/compare/server-v1.22.1...server-v1.23.0) (2026-12-03)


### Features

* the TypeScript SDK packages are @pontive/server, @pontive/nextjs, @pontive/react and @pontive/vue ([730a257](https://github.com/revotech-group/pontkit/commit/730a257f92ec46baf22364b1109eec2f652c7183))


### Bug Fixes

* **types:** declarations resolve under moduleResolution node16 and nodenext, from ES modules and CommonJS ([3e6e636](https://github.com/revotech-group/pontkit/commit/3e6e636284b3a0001943b35078c8a098bb17342e))

## [1.22.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.22.0...pontkit-server-v1.22.1) (2026-12-03)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.22.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.21.0...pontkit-server-v1.22.0) (2026-12-03)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.21.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.20.1...pontkit-server-v1.21.0) (2026-12-03)


### Features

* **server:** the session and the verified principal carry the access token's claims ([a971b56](https://github.com/revotech-group/pontkit/commit/a971b56ef57cd4ea4b0a33cb7d558abcec829c22))

## [1.20.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.20.0...pontkit-server-v1.20.1) (2026-12-03)


### Bug Fixes

* **server:** the keyless notice links www.pontive.com/docs/unclaimed-instances ([0d2d458](https://github.com/revotech-group/pontkit/commit/0d2d4582159906e90b4a6100830abae6f40cafcd))

## [1.20.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.19.0...pontkit-server-v1.20.0) (2026-12-02)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.19.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.18.0...pontkit-server-v1.19.0) (2026-12-02)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.18.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.17.0...pontkit-server-v1.18.0) (2026-12-02)


### Features

* **server:** config falls back to the PONTIVE_ variables, and development with no issuer runs in keyless mode ([223c1e1](https://github.com/revotech-group/pontkit/commit/223c1e16d83ba6becb1194b3dda4da4de5b6055b))

## [1.17.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.16.0...pontkit-server-v1.17.0) (2026-12-02)


### Features

* **server:** on an app builder's preview, server sessions sign in through the auth domain's hosted preview callback ([15577e2](https://github.com/revotech-group/pontkit/commit/15577e256f67cad02922fe552ed5ab3d4300a147))

## [1.16.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.5...pontkit-server-v1.16.0) (2026-12-02)


### Features

* **server:** in an app builder's preview, server sessions write SameSite=None cookies and sign in through a popup ([f70baea](https://github.com/revotech-group/pontkit/commit/f70baea3da8225febe8fd4de44353bae41e42ce5))

## [1.15.5](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.4...pontkit-server-v1.15.5) (2026-12-01)


### Bug Fixes

* **server:** a management token is requested for the management API's origin, route review D51 ([97613f7](https://github.com/revotech-group/pontkit/commit/97613f70dd9e10d417f8b5b3a302d6c68a3d4471))

## [1.15.4](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.3...pontkit-server-v1.15.4) (2026-12-01)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.15.3](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.2...pontkit-server-v1.15.3) (2026-11-30)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.15.2](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.1...pontkit-server-v1.15.2) (2026-11-30)


### Bug Fixes

* **server:** managementUrl is read as the management API's origin — a /v1, /mgmt or /mgmt/v1 suffix is dropped once, so the token audience stays {origin}/mgmt, the API routes {origin}/v1/… and the derived authz host its bare origin ([b6f7f66](https://github.com/revotech-group/pontkit/commit/b6f7f669df487a0acc073aee753e09ddea94be5a))

## [1.15.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.15.0...pontkit-server-v1.15.1) (2026-11-30)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.15.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.14.0...pontkit-server-v1.15.0) (2026-11-30)


### Features

* **server:** authorization checks speak AuthZEN on the authz host — evaluation, evaluations and resource search — and the API metadata is read from /v1/apis (pontive-spec api-route-review D11, D12, D24) ([ae40fd1](https://github.com/revotech-group/pontkit/commit/ae40fd1b15a8fc6e4032883fef9aa011e4bef0e4))

## [1.14.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.13.0...pontkit-server-v1.14.0) (2026-11-30)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.13.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.12.0...pontkit-server-v1.13.0) (2026-11-29)


### Features

* **server:** requireTool maps an MCP tool call to the scopes that list the tool, refused with 403 insufficient_scope before the transport (pontive-spec 44 §11, §12; 20 A3, A4; plan §9.4) ([094c520](https://github.com/revotech-group/pontkit/commit/094c520f7512bd3a79128c4949213f75b3347954))

## [1.12.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.11.0...pontkit-server-v1.12.0) (2026-11-29)


### Features

* **server:** filterAccessible for permission-aware retrieval, and checkMany renamed checkBatch (pontive-spec 20 G1; plan §9.5) ([5d7469a](https://github.com/revotech-group/pontkit/commit/5d7469a706bdc2d83629f05a6cb18eaf33adef2d))

## [1.11.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.10.0...pontkit-server-v1.11.0) (2026-11-29)


### Bug Fixes

* **server:** authorization errors read management-api's { error: { code } }, and a delegated listing sends its token in a POST body, never the URL ([f80e134](https://github.com/revotech-group/pontkit/commit/f80e1345b28c39ab1fa3075d588be1146a0736b3))

## [1.10.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.9.0...pontkit-server-v1.10.0) (2026-11-29)


### Features

* **server:** delegated principals and an authorization client that checks them by token (pontive-spec 20 C3, G1, OD-21; plan §9.3, §9.5) ([68c7698](https://github.com/revotech-group/pontkit/commit/68c76982ae8d40a816f5d9c75f9d3569c4b2998f))

## [1.9.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.8.0...pontkit-server-v1.9.0) (2026-11-28)


### Features

* **server:** resource-server middleware for APIs and MCP servers (pontive-spec 44 §11) ([1c231bb](https://github.com/revotech-group/pontkit/commit/1c231bb185fd4ff20518d21023fa74a5397455ea))

## [1.8.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.7.0...pontkit-server-v1.8.0) (2026-11-24)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.7.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.6.0...pontkit-server-v1.7.0) (2026-11-23)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.6.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.5.2...pontkit-server-v1.6.0) (2026-11-19)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.5.2](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.5.1...pontkit-server-v1.5.2) (2026-10-09)


### Bug Fixes

* the auth proxy mounts at /__pontive by default ([aea7e5e](https://github.com/revotech-group/pontkit/commit/aea7e5e4aa8d6545ec1965076604fa0bd10627e0))

## [1.5.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.5.0...pontkit-server-v1.5.1) (2026-10-06)


### Bug Fixes

* invitation ([0efc7ec](https://github.com/revotech-group/pontkit/commit/0efc7ecb5b2b247d80dfc7c5589e9a0f43dfba77))

## [1.5.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.4.2...pontkit-server-v1.5.0) (2026-09-28)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.4.2](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.4.1...pontkit-server-v1.4.2) (2026-09-27)


### Bug Fixes

* browser-mode organization switch redirects to a path ([#102](https://github.com/revotech-group/pontkit/issues/102)) ([088eb89](https://github.com/revotech-group/pontkit/commit/088eb893f5cc9497d93dac4fc7639ae0e473e1cd))

## [1.4.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.4.0...pontkit-server-v1.4.1) (2026-09-27)


### Bug Fixes

* session.organization no longer reports a single role ([#100](https://github.com/revotech-group/pontkit/issues/100)) ([a4b4fe0](https://github.com/revotech-group/pontkit/commit/a4b4fe0dc553e79e05e041ac9b6c450d48d62818))

## [1.4.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.3.0...pontkit-server-v1.4.0) (2026-09-27)


### Features

* organization-scoped sessions in the server SDK ([#98](https://github.com/revotech-group/pontkit/issues/98)) ([3380e4f](https://github.com/revotech-group/pontkit/commit/3380e4f8adbe220bfbdb8d6d13953d6eafb263ca))

## [1.3.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.2.1...pontkit-server-v1.3.0) (2026-09-26)


### Features

* browser-mode sessions carry the user's profile ([#96](https://github.com/revotech-group/pontkit/issues/96)) ([241cfed](https://github.com/revotech-group/pontkit/commit/241cfedcb99c792c4eb181ca79c9ba780d2575bf))

## [1.2.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.2.0...pontkit-server-v1.2.1) (2026-09-26)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.2.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.1.1...pontkit-server-v1.2.0) (2026-09-26)


### Features

* server-side sessions for browser-SDK apps ([#92](https://github.com/revotech-group/pontkit/issues/92)) ([4189f74](https://github.com/revotech-group/pontkit/commit/4189f74fb229310d3694c35a977db6aca37a581f))

## [1.1.1](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.1.0...pontkit-server-v1.1.1) (2026-09-26)


### Bug Fixes

* the session middleware leaves the SDK's own routes alone ([#90](https://github.com/revotech-group/pontkit/issues/90)) ([05520e4](https://github.com/revotech-group/pontkit/commit/05520e46d083fbe700424fb0709c5ef6534524c5))

## [1.1.0](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.0.4...pontkit-server-v1.1.0) (2026-09-26)


### Miscellaneous Chores

* **pontkit-server:** Synchronize pontkit versions

## [1.0.4](https://github.com/revotech-group/pontkit/compare/pontkit-server-v1.0.4...pontkit-server-v1.0.4) (2026-09-26)


### Features

* server-side sessions for confidential apps ([#85](https://github.com/revotech-group/pontkit/issues/85)) ([51c5d43](https://github.com/revotech-group/pontkit/commit/51c5d43285831aa06e085568913e2de5011a46fe))
