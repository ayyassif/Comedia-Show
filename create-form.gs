/**
 * Creates the Daily standup Google Form + its responses Sheet.
 * 1. Go to https://script.google.com → New project → paste this → Save.
 * 2. Click Run (function: createStandupForm) and allow access.
 * 3. Open View → Logs (or Execution log): copy the two links it prints.
 */
function createStandupForm() {
  var form = FormApp.create('Daily standup')
    .setDescription('Fill this in at the end of each day.')
    .setCollectEmail(false)
    .setAllowResponseEdits(false)
    .setConfirmationMessage('Thanks! See you tomorrow.');

  form.addTextItem().setTitle('Your name').setRequired(true);
  form.addParagraphTextItem().setTitle('What did you do today?').setRequired(true);
  form.addParagraphTextItem().setTitle('What are you planning to do tomorrow?').setRequired(true);
  form.addParagraphTextItem().setTitle('What blockers have you got?')
    .setHelpText('Write "none" if nothing is blocking you.').setRequired(false);

  var sheet = SpreadsheetApp.create('Daily standup (responses)');
  // US locale + your time zone, so the bot reads the dates correctly
  sheet.setSpreadsheetLocale('en_US');
  sheet.setSpreadsheetTimeZone(Session.getScriptTimeZone());
  form.setDestination(FormApp.DestinationType.SPREADSHEET, sheet.getId());

  Logger.log('FORM_URL=' + form.getPublishedUrl());
  Logger.log('Responses sheet (publish it as CSV, see README): ' + sheet.getUrl());
}
