export function normalizeTopic(value) {
  return value.trim().toLowerCase();
}

export function joinTopic(namespace, name) {
  return namespace + ":" + normalizeTopic(name);
}
