---
slug: uuid-v4-or-v7-which-to-choose-for-primary-keys
title: 'UUID v4 or v7: Which to Choose for Your Primary Keys?'
description: >-
  You know UUID v4 by heart, but UUID v7 changes the game. Here is why modern
  databases are switching, with concrete examples.
excerpt: >-
  You know UUID v4 by heart, but UUID v7 changes the game. Here is why modern
  databases are switching, with concrete examples.
keywords:
  - development
  - technology
sourceHash: 396ac1aa8e4cf27a5d9e6125
translatedAt: '2026-12-07T10:50:50.547Z'
---
# UUID v4 or v7: Which to Choose for Your Primary Keys?

In modern application development, choosing a database primary key is a foundational decision. For years, the alternative boiled down to a binary choice: auto-incrementing (classic integers like 1, 2, 3...) or UUID version 4 (random).

However, a new standard has emerged and is changing the game for data organization: UUID version 7. This article analyzes the fundamental differences between these versions, their impacts on your database performance, and how to use the right tools to generate your identifiers on a daily basis.

## The Historical Limits of UUID v4

UUID v4 relies on pure randomness. When you generate this type of identifier, it looks like this: `f47ac10b-58cc-4372-a567-0e02b2c3d479`.

This entirely random nature has a major advantage: it is impossible to guess the number of records created or anticipate the value of the next key. This is ideal for the security and privacy of URLs or public references.

On the database side, however, it is an indexing nightmare. Database engines (like PostgreSQL, MySQL, or SQLite) generally store primary keys in tree structures, often B-Trees. When a new record arrives with a completely random identifier, the database must insert this new row at an entirely unpredictable spot in the index. This causes frequent block movements in memory and on disk, a phenomenon called index fragmentation, which significantly slows down writes as the table grows.

## The Savior Arrival of UUID v7

UUID v7 solves this performance issue while keeping the benefits of universally unique identifiers. The major revolution of version 7 lies in its architecture: it embeds a **UNIX timestamp** in the first bits of the identifier.

In practice, UUID v7s are chronological. An identifier generated today will always be "greater" (lexicographically and numerically) than an identifier generated yesterday.

This property changes everything for performance:

1. **Sequential insertion:** Since new identifiers are globally sorted in chronological order, the database always adds them to the end of the B-Tree index, thus avoiding fragmentation.
2. **Maximum compatibility:** They remain standard 128-bit UUIDs, meaning they work wherever UUID v4s are already accepted (distributed systems, microservices, offline synchronization).
3. **Implicit traceability:** Without even looking at a creation date column, you can approximately tell when a record was inserted just by analyzing its identifier.

## When to Use Which Version?

Despite the clear technical advantage of version 7 for storage performance, each version keeps its relevance depending on the context:

- **Use UUID v4** when absolute privacy is paramount and you want to avoid any temporal correlation between created objects. It is perfect for temporary session tokens or publicly shared object identifiers where the creation order must leave no trace.
- **Use UUID v7** for all your relational database primary keys in write-heavy applications, or in distributed architectures where indexing performance is critical.

## Easily Generate Your Identifiers

Whether you are designing a new data model or testing migration workflows, having quick access to an identifier generator is essential. For your development needs, you can use the [UUID Generator](https://jchub.dev/fr/outils/uuid-generator) tool from JcHub to create UUID v1, v4, and v7 in bulk, directly from your browser and with complete security.

By adopting the right identifier versions for your use cases, you guarantee both the scalability of your systems and the cleanliness of your software architectures.
