/**
 * Options that complete a redis:// URL for ioredis 4.x.
 *
 * ioredis 4 reads the password from the URL but drops the username, so a URL
 * naming a Valkey ACL user (fraios spec 311: `redis://<user>:<password>@…`)
 * would AUTH with the password alone, as the `default` user, which accepts
 * any password while it has none. The username is therefore passed as the
 * `username` option, which ioredis 4 does send (AUTH <user> <password>).
 * A URL without a username adds nothing, as before. A URL with a placeholder
 * username (`redis://h:pw@…`) now authenticates as that user, as ioredis 5
 * (cubejs) already does with the same URL.
 */
export function redisUrlOptions(redisUrl) {
  let raw = "";
  try {
    raw = new URL(redisUrl).username;
  } catch {
    return {};
  }
  if (!raw) return {};
  let username = raw;
  try {
    username = decodeURIComponent(raw);
  } catch {
    // Malformed percent-encoding: send it as written rather than drop it
    // (dropping it would run as `default`).
  }
  return { username };
}
