export const Playground = {
  ORIGIN: 'https://aistudio.google.com',
  UPSTREAM: 'https://alkalimakersuite-pa.clients6.google.com',
  RPC: 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService',
  BOOTSTRAP_MODEL: 'gemini-3.8-flash',
  REGION_PAUSE_NOTICE:
    'Google AI Studio 不支持当前出口 IP 所在地区。上游调用已暂停，请检查出口网络后在「概览」恢复调用。',
} as const;

export function chatUrl(authUser: number): string {
  const account = authUser > 0 ? `/u/${authUser}` : '';
  return `${Playground.ORIGIN}${account}/prompts/new_chat?temporary=true&model=${Playground.BOOTSTRAP_MODEL}`;
}
