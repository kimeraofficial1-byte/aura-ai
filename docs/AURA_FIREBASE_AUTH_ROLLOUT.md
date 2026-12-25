# AURA AI — Firebase Authentication rollout

## Stato

Questa implementazione è sul ramo `aura/evolution/phase-0-audit` e non è ancora distribuita su Render. Il servizio Render continua a seguire `main`.

- Android: Google Sign-In nativo tramite Capacitor Firebase Authentication.
- Web: Google Sign-In tramite Firebase Web SDK, con popup e fallback redirect quando il browser blocca i popup.
- Client: l'ID token Firebase viene aggiunto alle richieste API Web e Android quando esiste una sessione autenticata; le richieste anonime restano possibili finché l'obbligo non viene attivato.
- Server: verifica firma RS256 e claim Firebase usando i certificati pubblici HTTPS di Google, con cache secondo `Cache-Control`.
- CORS: autorizza l'header `Authorization`.
- `/api/health`: resta pubblico.
- Le altre API supportano autenticazione opzionale e possono essere rese obbligatorie con `AURA_REQUIRE_AUTH=true`.

## Configurazione Firebase Web

Prima di testare il login web, in Firebase Console aprire Authentication → Settings → Authorized domains e verificare che sia presente il dominio dell'app web, senza schema o percorso (ad esempio `aura-ai-hp4i.onrender.com`). Aggiungere anche eventuali domini personalizzati effettivamente utilizzati.

La configurazione web Firebase nel client è una configurazione pubblica dell'app, non una credenziale server. Non inserirvi chiavi private o service-account.

## Configurazione Render prevista

Dopo approvazione e merge della PR, impostare nel servizio Render:

| Variabile | Valore | Segreto |
|---|---|---|
| `FIREBASE_PROJECT_ID` | `pro-essence-slxdt` | No |
| `AURA_REQUIRE_AUTH` | `false` durante il rollout | No |

Non aggiungere chiavi private Firebase, file service-account o token client a GitHub o al bundle Android. La verifica implementata usa i certificati pubblici Firebase e non richiede una chiave privata di servizio.

## Fasi di attivazione

1. Distribuire il backend con `FIREBASE_PROJECT_ID` configurato e `AURA_REQUIRE_AUTH=false`.
2. Verificare su Android e Web il login Google, il recupero dell'ID token e la risposta del backend.
3. Verificare che richieste anonime restino disponibili durante il rollout e che token non validi vengano rifiutati.
4. Completare l'accesso web prima di rendere obbligatoria l'autenticazione per tutte le piattaforme.
5. Attivare `AURA_REQUIRE_AUTH=true` solo dopo aver verificato i flussi web e Android e aver previsto una gestione chiara degli utenti non autenticati.

## Limiti noti da chiudere prima del rollout obbligatorio

- La verifica attuale controlla firma, issuer, audience, scadenza, issued-at, auth-time e UID. Non interroga lo stato di revoca Firebase: un token già emesso può restare valido fino alla scadenza anche dopo una revoca lato account.
- Le API attuali non persistono dati personali server-side. Se in futuro AURA salva dati utente sul backend, ogni record e query dovrà essere vincolato al `uid` verificato sul server, mai a un UID fornito nel body.
- L'autenticazione non concede né sostituisce il consenso alla memoria emotiva. Il consenso resta separato, specifico e revocabile.
- Il logout rimuove la sessione sul dispositivo; non deve essere descritto come cancellazione dei dati remoti o revoca immediata di ogni token già emesso.

## Regola di sicurezza

Non abilitare l'obbligo globale di login finché le versioni Android e web non sono entrambe pronte. Nessun merge o deploy automatico viene autorizzato da questo documento.
