/**
 * Options that complete a redis:// URL for ioredis 4.x.
 *
 * ioredis 4 reads the password from the URL but drops the username, so a URL
 * naming a Valkey ACL user (fraios spec 311: `redis://<user>:<password>@…`)
 * would AUTH with the password alone, as the `default` user, which accepts
 * any password while it has none. The username is therefore passed as the
 * `username` option, which ioredis 4 does send (AUTH <user> <password>).
 * A URL without a username adds nothing, as before.
 */
export function redisUrlOptions(redisUrl) {
  let username = "";
  try {
    username = decodeURIComponent(new URL(redisUrl).username);
  } catch {
    return {};
  }
  return username ? { username } : {};
}
