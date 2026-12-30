import type { RuntimeTranslations } from './en.js';

export const PT_BR_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': 'Entrar no Modo de Planejamento',
  'plan.entry.question': 'Entrar no Modo de Planejamento para esta tarefa?',
  'plan.entry.confirm.label': 'Confirmar',
  'plan.entry.confirm.description': 'Investigar e preparar um plano antes da implementação.',
  'plan.entry.decline.label': 'Recusar',
  'plan.entry.decline.description': 'Continuar sem entrar no Modo de Planejamento.',
  'plan.implementation.display': 'Implementar este plano',
  'questionnaire.noAnswer': 'Sem resposta',
  'questionnaire.others': 'Outros',
  'permission.reason.fromPtcPrefix': 'De PTC: ',
  'permission.reason.fromPluginPrefix': 'Do plugin ',
  'backgroundTask.defaultBashDisplayName': 'Bash em segundo plano',
  'handoff.fallback.empty': '(Não há conteúdo de conversa resumível na sessão local.)',
  'handoff.fallback.recentHeader': 'Conversa recente na sessão local:',
  'miniappCreation.defaultSessionTitle': 'Criação de app',
  'miniappCreation.defaultReferenceTitle': 'Tarefa existente',
  'miniappCreation.maintenanceRecoveryDisplay':
    'A conversa de manutenção anterior não foi mais encontrada. Inspecione o Mini App existente, restaure o contexto de manutenção mantendo o app atual e seus dados e aguarde minhas solicitações de alteração.',
  'miniappCreation.defaultCreationRequirement':
    'Crie um Mini App com base na tarefa de referência.',
  'miniappCreation.referenceTaskPrefix': 'Tarefa de referência: ',
  'nestedRuntime.deleteGuard':
    'A proteção contra exclusão está ativada para esta sessão do agente (modo do sistema de arquivos sandbox "delete_guard"), portanto o MiniMax Code não pode ser iniciado dentro dela. Um Runtime aninhado poderia criar arquivos de bloqueio e propriedade fora do espaço de trabalho sem conseguir removê-los, deixando bloqueios obsoletos que impedem inicializações futuras. Esta execução aninhada foi interrompida antes de criar qualquer estado do Runtime. Execute o MiniMax Code em um terminal fora desta sessão do agente.',
  'update.versionedInstalled':
    'O MCode {version} foi instalado. Novas sessões do MCode usarão esta versão; as sessões em andamento podem continuar normalmente.',
  'imNotify.source.fromBunny': 'De Bunny',
  'imNotify.source.fromNamedSession': 'Da sessão do MiniMax Code "{title}"',
  'imNotify.source.fromUntitledSession': 'Do MiniMax Code',
  'imNotify.source.replyHintSuffix': ' · Responda no app para desktop',
  'imNotify.tag': 'Aviso',
  'imNotify.continuation': ' (cont.)',
} as const satisfies RuntimeTranslations;
