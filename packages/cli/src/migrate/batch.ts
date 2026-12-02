/**
 * Splitting an import into the API's batches (spec 46 §15): at most 100 users
 * per `ImportUsers` call, at most 100 organizations and 1,000 member entries
 * per `ImportOrganizations` call, and a body under the API's 1 MB.
 */
import type { ImportMember, ImportOrganization, ImportUser } from "./types";

export const MAX_USERS = 100;
export const MAX_ORGANIZATIONS = 100;
export const MAX_MEMBERS = 1000;
/** Under the API's 1 MB, leaving room for the envelope. */
export const MAX_BODY_BYTES = 900_000;

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Users in batches of at most 100 and under the body limit, in order. */
export async function* userBatches(users: AsyncIterable<ImportUser>, max = MAX_USERS): AsyncGenerator<ImportUser[]> {
  let batch: ImportUser[] = [];
  let bytes = 0;
  for await (const user of users) {
    const n = size(user) + 1;
    if (batch.length > 0 && (batch.length >= max || bytes + n > MAX_BODY_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(user);
    bytes += n;
  }
  if (batch.length > 0) yield batch;
}

const isOwner = (m: ImportMember) => m.roles.includes("owner");

/**
 * Organizations in batches of at most 100 rows and 1,000 member entries.
 *
 * An organization with more members than a batch has room for is split into
 * several rows with the same `external_id`, each carrying the next members:
 * the API creates it from the first and adds the rest to it (§5.3). Owners
 * come first, so the row that creates the organization carries one
 * (`owners_required`).
 */
export async function* organizationBatches(
  organizations: AsyncIterable<ImportOrganization>,
  limits: { organizations: number; members: number } = { organizations: MAX_ORGANIZATIONS, members: MAX_MEMBERS },
): AsyncGenerator<ImportOrganization[]> {
  let batch: ImportOrganization[] = [];
  let members = 0;
  let bytes = 0;

  const flush = function* () {
    if (batch.length > 0) yield batch;
    batch = [];
    members = 0;
    bytes = 0;
  };

  for await (const organization of organizations) {
    const ordered = [...organization.members.filter(isOwner), ...organization.members.filter((m) => !isOwner(m))];
    const { members: _all, ...fields } = organization;
    const fieldBytes = size(fields) + 16;
    let next = 0;
    let placed = false;

    do {
      const room = limits.members - members;
      if (batch.length >= limits.organizations || (room <= 0 && ordered.length > next) || (batch.length > 0 && bytes + fieldBytes > MAX_BODY_BYTES)) {
        yield* flush();
        continue;
      }

      const chunk: ImportMember[] = [];
      let chunkBytes = 0;
      while (next < ordered.length && chunk.length < limits.members - members) {
        const n = size(ordered[next]) + 1;
        if (bytes + fieldBytes + chunkBytes + n > MAX_BODY_BYTES && (chunk.length > 0 || batch.length > 0)) break;
        chunk.push(ordered[next]);
        chunkBytes += n;
        next++;
      }

      if (chunk.length === 0 && next < ordered.length) {
        // No room left in this batch for even one member: start the next one.
        yield* flush();
        continue;
      }

      batch.push({ ...fields, members: chunk });
      members += chunk.length;
      bytes += fieldBytes + chunkBytes;
      placed = true;
    } while (next < ordered.length || !placed);
  }

  yield* flush();
}

/** How many member entries a batch carries. */
export function memberCount(batch: ImportOrganization[]): number {
  return batch.reduce((n, o) => n + o.members.length, 0);
}
