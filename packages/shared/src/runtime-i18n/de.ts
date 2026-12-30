import type { RuntimeTranslations } from './en.js';

export const DE_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': 'Planmodus starten',
  'plan.entry.question': 'Für diese Aufgabe in den Planmodus wechseln?',
  'plan.entry.confirm.label': 'Bestätigen',
  'plan.entry.confirm.description': 'Vor der Umsetzung zuerst untersuchen und einen Plan erstellen.',
  'plan.entry.decline.label': 'Ablehnen',
  'plan.entry.decline.description': 'Ohne Planmodus fortfahren.',
  'plan.implementation.display': 'Diesen Plan umsetzen',
  'questionnaire.noAnswer': 'Keine Antwort',
  'questionnaire.others': 'Sonstiges',
  'permission.reason.fromPtcPrefix': 'Von PTC: ',
  'permission.reason.fromPluginPrefix': 'Von Plugin ',
  'backgroundTask.defaultBashDisplayName': 'Hintergrund-Bash',
  'handoff.fallback.empty': '(Kein zusammenfassbarer Gesprächsinhalt in der lokalen Sitzung.)',
  'handoff.fallback.recentHeader': 'Letzte Unterhaltung in der lokalen Sitzung:',
  'miniappCreation.defaultSessionTitle': 'App-Erstellung',
  'miniappCreation.defaultReferenceTitle': 'Vorhandene Aufgabe',
  'miniappCreation.maintenanceRecoveryDisplay':
    'Die vorherige Wartungsunterhaltung konnte nicht mehr gefunden werden. Prüfe die bestehende Mini App, stelle den Wartungskontext unter Beibehaltung der aktuellen App und ihrer Daten wieder her und warte auf meine Änderungswünsche.',
  'miniappCreation.defaultCreationRequirement':
    'Erstelle eine Mini App basierend auf der Referenzaufgabe.',
  'miniappCreation.referenceTaskPrefix': 'Referenzaufgabe: ',
  'nestedRuntime.deleteGuard':
    'Für diese Agent-Sitzung ist der Löschschutz aktiviert (Sandbox-Dateisystemmodus "delete_guard"), daher kann MiniMax Code darin nicht gestartet werden. Eine verschachtelte Runtime könnte Sperr- und Besitzdateien außerhalb des Arbeitsbereichs anlegen, sie aber nicht entfernen, sodass verwaiste Sperren spätere Starts blockieren. Dieser verschachtelte Start wurde beendet, bevor Runtime-Zustand erzeugt wurde. Starte MiniMax Code in einem Terminal außerhalb dieser Agent-Sitzung.',
  'update.versionedInstalled':
    'MCode {version} wurde installiert. Neue MCode-Sitzungen verwenden diese Version; laufende Sitzungen können normal fortgesetzt werden.',
  'imNotify.source.fromBunny': 'Von Bunny',
  'imNotify.source.fromNamedSession': 'Aus der MiniMax Code-Sitzung „{title}“',
  'imNotify.source.fromUntitledSession': 'Aus MiniMax Code',
  'imNotify.source.replyHintSuffix': ' · In der Desktop-App antworten',
  'imNotify.tag': 'Hinweis',
  'imNotify.continuation': ' (Forts.)',
} as const satisfies RuntimeTranslations;
