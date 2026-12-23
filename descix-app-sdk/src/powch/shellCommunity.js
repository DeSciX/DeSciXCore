/**
 * shellCommunity - which community the shell names to Powch when it opens Powch for sign-in or
 * account creation (POWCH_LOGIN's `communityId`, a display hint for Powch's first-run welcome step).
 *
 * Only a shell that is SHOWING an app names one, and the one fact app-sdk holds about that is the
 * standalone binding (AppData.appModeConfig.appId, set at SDK_READY from the served or declared
 * binding). Its community is the community_id of AppData.selectedApp when that record IS the bound app
 * (the platform's view owner selects the bound app's record once store data has loaded).
 *   - The store (no binding) names none, whatever AppData.selectedApp holds: that record persists in
 *     localStorage and says nothing about what the store is showing now.
 *   - The binding itself carries no community (util/appBinding.js APP_BINDING_CONTRACT: mode, appId,
 *     appUrl, source, defaultView), so until the bound app's record is selected the field is omitted.
 *   - The id is passed as the platform record holds it (a non-empty string); its form is Powch's to judge.
 *
 * @param {{selectedApp?: {app_id?: string, community_id?: *}|null,
 *   appModeConfig?: {appId?: string}|null}} appData - AppData (passed in, so this stays free of the shell's graph)
 * @returns {string|null}
 */
export function shellCommunityId(appData) {
  if (!appData) throw new Error('shellCommunityId: appData (the shell AppData) is required');
  const boundAppId = appData.appModeConfig?.appId;
  if (!boundAppId) return null;
  const app = appData.selectedApp;
  if (!app || app.app_id !== boundAppId) return null;
  const id = app.community_id;
  return typeof id === 'string' && id !== '' ? id : null;
}
