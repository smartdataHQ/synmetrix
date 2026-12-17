// Old Hasura metadata or events already scheduled during the rollout may still
// call this route. Acknowledge them without opening or deleting the old stream.
export default async () => ({ retired: true });
