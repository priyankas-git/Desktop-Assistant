/**
 * Desktop-Assistant: Unit Test Suite for Command Interpretation & Security
 */

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

async function runUnitTests() {
  console.log('='.repeat(60));
  console.log('STAGE 5 UNIT TEST SUITE: COMMAND INTERPRETER & SECURITY');
  console.log('='.repeat(60));

  const interpreterPath = path.join(projectRoot, 'dist-electron', 'services', 'commandInterpreter.js');
  const { interpretCommand, normalizeSpokenText, sanitizeAndValidateUrl } = await import(
    'file:///' + interpreterPath.replace(/\\/g, '/')
  );
  const spotifyServicePath = path.join(projectRoot, 'dist-electron', 'services', 'spotifyService.js');
  const {
    executeSpotifyMediaAction,
    buildSpotifySearchUri,
    buildSpotifyLikedSongsUri,
    buildSpotifyTrackUri,
    selectBestTrackCandidate,
  } = await import('file:///' + spotifyServicePath.replace(/\\/g, '/'));
  const spotifyAuthPath = path.join(projectRoot, 'dist-electron', 'services', 'spotifyAuthService.js');
  const { generatePkcePair, buildSpotifyAuthorizeUrl } = await import(
    'file:///' + spotifyAuthPath.replace(/\\/g, '/')
  );

  let passed = 0;
  let failed = 0;

  function assertTest(name, condition, actual) {
    if (condition) {
      console.log(`  [PASS] ${name}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${name} (Actual: ${JSON.stringify(actual)})`);
      failed++;
    }
  }

  // 1. Text Normalization
  console.log('\n[Suite 1] Text Normalization & Preamble Stripping');
  assertTest('Strips "can you please"', normalizeSpokenText('Can you please open Chrome') === 'open chrome', normalizeSpokenText('Can you please open Chrome'));
  assertTest('Strips "hey owl"', normalizeSpokenText('Hey owl what time is it?') === 'what time is it', normalizeSpokenText('Hey owl what time is it?'));
  assertTest('Strips "mischief managed"', normalizeSpokenText('Mischief managed take a screenshot!') === 'take a screenshot', normalizeSpokenText('Mischief managed take a screenshot!'));
  assertTest('Strips trailing punctuation', normalizeSpokenText('What is today\'s date?!?') === 'what is todays date', normalizeSpokenText('What is today\'s date?!?'));
  assertTest('Normalizes "Take a screen shot." spacing & punctuation', normalizeSpokenText('Take a screen shot.') === 'take a screenshot', normalizeSpokenText('Take a screen shot.'));
  assertTest('Normalizes chained preambles & trailing please', normalizeSpokenText('Okay, hey owl, could you please take a screen shot, please?') === 'take a screenshot', normalizeSpokenText('Okay, hey owl, could you please take a screen shot, please?'));
  assertTest('Normalizes capitalization and extra whitespace', normalizeSpokenText('   OPEN   Calculator!  ') === 'open calculator', normalizeSpokenText('   OPEN   Calculator!  '));
  assertTest('Normalizes STT split words (Note Pad, You Tube, Git Hub)', normalizeSpokenText('Open Note Pad') === 'open notepad' && normalizeSpokenText('Open You Tube') === 'open youtube' && normalizeSpokenText('Open Git Hub') === 'open github', [normalizeSpokenText('Open Note Pad'), normalizeSpokenText('Open You Tube'), normalizeSpokenText('Open Git Hub')]);

  // 2. Open Applications & Natural Language Variations
  console.log('\n[Suite 2] Open Applications & Natural Variations');
  const chromeTests = [
    'Open Chrome',
    'Launch Chrome',
    'Start Chrome',
    'open google chrome',
    'Launch Google Chrome!',
    'Can you open Chrome?',
    'launch my browser',
    'open web browser',
    'open browser',
    'start chrome',
  ];
  for (const phrase of chromeTests) {
    const res = interpretCommand(phrase);
    assertTest(`"${phrase}" -> chrome`, res.category === 'open_app' && res.app === 'chrome', res);
  }

  const otherAppTests = [
    { phrase: 'Open Spotify', app: 'spotify' },
    { phrase: 'Launch Spotify', app: 'spotify' },
    { phrase: 'play music', app: 'spotify' },
    { phrase: 'Open Windows Camera', app: 'camera' },
    { phrase: 'Start Camera', app: 'camera' },
    { phrase: 'launch webcam', app: 'camera' },
    { phrase: 'Open Calculator', app: 'calculator' },
    { phrase: 'Launch Calculator', app: 'calculator' },
    { phrase: 'Start Calculator', app: 'calculator' },
    { phrase: 'open the calculator', app: 'calculator' },
    { phrase: 'launch calc', app: 'calculator' },
    { phrase: 'Open Notepad', app: 'notepad' },
    { phrase: 'Launch Note Pad', app: 'notepad' },
    { phrase: 'open the text editor', app: 'notepad' },
    { phrase: 'Open Visual Studio Code', app: 'vscode' },
    { phrase: 'launch vs code', app: 'vscode' },
    { phrase: 'Start V S Code', app: 'vscode' },
    { phrase: 'open code', app: 'vscode' },
  ];
  for (const { phrase, app } of otherAppTests) {
    const res = interpretCommand(phrase);
    assertTest(`"${phrase}" -> ${app}`, res.category === 'open_app' && res.app === app, res);
  }

  // 3. Open Websites
  console.log('\n[Suite 3] Open Websites & Safe URLs');
  const webTests = [
    { phrase: 'Open YouTube', site: 'YouTube', url: 'https://www.youtube.com' },
    { phrase: 'Launch You Tube', site: 'YouTube', url: 'https://www.youtube.com' },
    { phrase: 'go to youtube.com', site: 'YouTube', url: 'https://www.youtube.com' },
    { phrase: 'Open GitHub', site: 'GitHub', url: 'https://github.com' },
    { phrase: 'Visit Git Hub', site: 'GitHub', url: 'https://github.com' },
    { phrase: 'Open Gmail', site: 'Gmail', url: 'https://mail.google.com' },
    { phrase: 'check my email', site: 'Gmail', url: 'https://mail.google.com' },
    { phrase: 'Open Google', site: 'Google', url: 'https://www.google.com' },
    { phrase: 'open reddit.com', site: 'reddit.com', url: 'https://reddit.com/' },
    { phrase: 'open reddit dot com', site: 'reddit.com', url: 'https://reddit.com/' },
    { phrase: 'browse to wikipedia.org', site: 'wikipedia.org', url: 'https://wikipedia.org/' },
  ];
  for (const { phrase, site, url } of webTests) {
    const res = interpretCommand(phrase);
    assertTest(`"${phrase}" -> ${site}`, res.category === 'open_website' && res.url === url, res);
  }

  // 4. URL Sanitization & Security Protection
  console.log('\n[Suite 4] URL Sanitization & Dangerous Scheme Rejection');
  assertTest('Rejects javascript: scheme', sanitizeAndValidateUrl('javascript:alert(1)').isValid === false);
  assertTest('Rejects file: scheme', sanitizeAndValidateUrl('file:///C:/Windows').isValid === false);
  assertTest('Rejects data: scheme', sanitizeAndValidateUrl('data:text/html,<b>xss</b>').isValid === false);
  assertTest('Rejects invalid hostnames without TLD', sanitizeAndValidateUrl('notadomain').isValid === false);
  assertTest('Accepts valid HTTPS URL', sanitizeAndValidateUrl('https://example.com/test').isValid === true);
  assertTest('Accepts domain without protocol and adds https', sanitizeAndValidateUrl('example.com').url === 'https://example.com/');

  // 5. Web Searches & Parameter Extraction
  console.log('\n[Suite 5] Web Searches & Parameter Extraction');
  const searchGoogle = interpretCommand('Search Google for cute golden retriever puppies');
  assertTest('Search Google for puppies -> google, "cute golden retriever puppies"',
    searchGoogle.category === 'web_search' &&
    searchGoogle.engine === 'google' &&
    searchGoogle.query === 'cute golden retriever puppies',
    searchGoogle
  );

  const searchYt = interpretCommand('Search YouTube for lo-fi beats to relax to');
  assertTest('Search YouTube for lo-fi -> youtube, "lo-fi beats to relax to"',
    searchYt.category === 'web_search' &&
    searchYt.engine === 'youtube' &&
    searchYt.query === 'lo-fi beats to relax to',
    searchYt
  );

  const playYt = interpretCommand('play Bohemian Rhapsody on YouTube');
  assertTest('Play on YouTube -> youtube, "Bohemian Rhapsody"',
    playYt.category === 'web_search' &&
    playYt.engine === 'youtube' &&
    playYt.query === 'bohemian rhapsody',
    playYt
  );

  // 6. Desktop Utilities
  console.log('\n[Suite 6] Desktop Utilities Routing & Transcription Variations');
  const utilTests = [
    { phrase: 'Take a screenshot', action: 'screenshot' },
    { phrase: 'Take a screen shot.', action: 'screenshot' },
    { phrase: 'Hey owl, take a screen shot please', action: 'screenshot' },
    { phrase: 'Capture my screen', action: 'screenshot' },
    { phrase: 'Capture screenshot', action: 'screenshot' },
    { phrase: 'capture a screen shot', action: 'screenshot' },
    { phrase: 'capture screen', action: 'screenshot' },
    { phrase: 'save screenshot', action: 'screenshot' },
    { phrase: 'grab a screenshot', action: 'screenshot' },
    { phrase: 'What time is it?', action: 'get_time' },
    { phrase: 'tell me the time', action: 'get_time' },
    { phrase: 'what is the time please?', action: 'get_time' },
    { phrase: 'What is today\'s date?', action: 'get_date' },
    { phrase: 'what day is it', action: 'get_date' },
    { phrase: 'what is the date today', action: 'get_date' },
    { phrase: 'Increase volume', action: 'volume_up' },
    { phrase: 'turn the volume up', action: 'volume_up' },
    { phrase: 'turn it up', action: 'volume_up' },
    { phrase: 'louder', action: 'volume_up' },
    { phrase: 'Decrease volume', action: 'volume_down' },
    { phrase: 'turn down the volume', action: 'volume_down' },
    { phrase: 'quieter', action: 'volume_down' },
    { phrase: 'Mute volume', action: 'volume_mute' },
    { phrase: 'mute the audio', action: 'volume_mute' },
    { phrase: 'silence', action: 'volume_mute' },
    { phrase: 'un mute', action: 'volume_mute' },
  ];
  for (const { phrase, action } of utilTests) {
    const res = interpretCommand(phrase);
    assertTest(`"${phrase}" -> ${action}`, res.category === 'desktop_utility' && res.action === action, res);
  }

  // 7. Lifecycle & Ambiguous Commands
  console.log('\n[Suite 7] Lifecycle, Ambiguous, and Unsupported Commands');
  assertTest('"go to sleep" -> sleep', interpretCommand('go to sleep').category === 'lifecycle' && interpretCommand('go to sleep').action === 'sleep');
  assertTest('"cancel" -> cancel', interpretCommand('cancel').category === 'lifecycle' && interpretCommand('cancel').action === 'cancel');
  assertTest('"search" alone -> ambiguous', interpretCommand('search').category === 'ambiguous');
  assertTest('"open" alone -> ambiguous', interpretCommand('open').category === 'ambiguous');
  assertTest('"delete system32" -> unsupported', interpretCommand('delete system32').category === 'unsupported');
  assertTest('"sudo rm -rf /" -> unsupported', interpretCommand('sudo rm -rf /').category === 'unsupported');
  assertTest('Empty string -> ambiguous', interpretCommand('').category === 'ambiguous');

  // 8. Safety Boundaries: Unrelated requests must NOT execute desktop actions
  console.log('\n[Suite 8] Precision & Unrelated Request Rejection');
  const unrelatedRequests = [
    'Explain what a screen shot is',
    'Delete my screenshots',
    'How do I build a calculator?',
    'Open terminal',
    'Open powershell',
    'Run rm -rf /',
    'What time does the movie start?',
    'Cancel my subscription',
    'Tell me a joke',
    'How is the weather today?',
  ];
  for (const phrase of unrelatedRequests) {
    const res = interpretCommand(phrase);
    assertTest(`Rejects unrelated "${phrase}" -> unsupported`, res.category === 'unsupported' && Boolean(res.reason), res);
  }

  // 9. Spotify Music Playback & Media Controls
  console.log('\n[Suite 9] Spotify Music Playback, Search Fallback & Media Controls');
  const darkRed = interpretCommand('Play Dark Red by Steve Lacy on Spotify.');
  assertTest(
    '"Play Dark Red by Steve Lacy on Spotify." -> track="dark red", artist="steve lacy"',
    darkRed.category === 'spotify_media' &&
      darkRed.action === 'play_track' &&
      darkRed.track === 'dark red' &&
      darkRed.artist === 'steve lacy' &&
      darkRed.query === 'dark red steve lacy',
    darkRed
  );

  const yellowColdplay = interpretCommand('Play Yellow by Coldplay on Spotify');
  assertTest(
    '"Play Yellow by Coldplay on Spotify" -> track="yellow", artist="coldplay"',
    yellowColdplay.category === 'spotify_media' &&
      yellowColdplay.action === 'play_track' &&
      yellowColdplay.track === 'yellow' &&
      yellowColdplay.artist === 'coldplay',
    yellowColdplay
  );

  const standByMe = interpretCommand('Play Stand by Me by Ben E King on Spotify');
  assertTest(
    '"Play Stand by Me by Ben E King on Spotify" -> greedy track="stand by me", artist="ben e king"',
    standByMe.category === 'spotify_media' &&
      standByMe.action === 'play_track' &&
      standByMe.track === 'stand by me' &&
      standByMe.artist === 'ben e king',
    standByMe
  );

  const connectSpotify = interpretCommand('Connect Spotify');
  assertTest(
    '"Connect Spotify" -> spotify_media:authenticate',
    connectSpotify.category === 'spotify_media' && connectSpotify.action === 'authenticate',
    connectSpotify
  );

  const artistOnly = interpretCommand('Play Steve Lacy on Spotify');
  assertTest(
    '"Play Steve Lacy on Spotify" -> play_query, query="steve lacy"',
    artistOnly.category === 'spotify_media' &&
      artistOnly.action === 'play_query' &&
      artistOnly.query === 'steve lacy',
    artistOnly
  );

  const likedSongs = interpretCommand('Play my liked songs on Spotify');
  assertTest(
    '"Play my liked songs on Spotify" -> play_liked',
    likedSongs.category === 'spotify_media' && likedSongs.action === 'play_liked',
    likedSongs
  );

  const spotifyControls = [
    { phrase: 'Pause Spotify', action: 'pause' },
    { phrase: 'Resume Spotify', action: 'resume' },
    { phrase: 'Skip this song', action: 'next' },
    { phrase: 'Play the previous song', action: 'previous' },
  ];
  for (const { phrase, action } of spotifyControls) {
    const res = interpretCommand(phrase);
    assertTest(`"${phrase}" -> spotify_media:${action}`, res.category === 'spotify_media' && res.action === action, res);
  }

  assertTest(
    '"Turn the volume up" -> volume_up',
    interpretCommand('Turn the volume up').category === 'desktop_utility' &&
      interpretCommand('Turn the volume up').action === 'volume_up'
  );
  assertTest(
    '"Turn the volume down" -> volume_down',
    interpretCommand('Turn the volume down').category === 'desktop_utility' &&
      interpretCommand('Turn the volume down').action === 'volume_down'
  );
  assertTest(
    '"Play on Spotify" alone -> ambiguous',
    interpretCommand('Play on Spotify').category === 'ambiguous'
  );
  assertTest(
    'Rejects unrelated "How do I play Dark Red on guitar?" -> unsupported',
    interpretCommand('How do I play Dark Red on guitar?').category === 'unsupported'
  );

  assertTest(
    'buildSpotifySearchUri constructs encoded spotify:search URI',
    buildSpotifySearchUri('dark red steve lacy') === 'spotify:search:dark%20red%20steve%20lacy',
    buildSpotifySearchUri('dark red steve lacy')
  );
  assertTest(
    'buildSpotifyLikedSongsUri constructs spotify:collection:tracks',
    buildSpotifyLikedSongsUri() === 'spotify:collection:tracks'
  );

  assertTest(
    'buildSpotifyTrackUri constructs spotify:track:<id>',
    buildSpotifyTrackUri('3AJwUDP919kvQ9QcozQPxg') === 'spotify:track:3AJwUDP919kvQ9QcozQPxg'
  );

  // PKCE OAuth helper checks (S256 challenge, zero client_secret)
  const pkce = generatePkcePair();
  const authUrl = buildSpotifyAuthorizeUrl('test-client-id-123', pkce);
  assertTest(
    'PKCE generates S256 authorize URL without client_secret',
    pkce.codeVerifier.length >= 43 &&
      pkce.codeChallenge.length >= 43 &&
      authUrl.includes('code_challenge_method=S256') &&
      authUrl.includes('client_id=test-client-id-123') &&
      !authUrl.includes('client_secret'),
    authUrl
  );

  // Track matching, artist filtering & ambiguity detection checks
  const yellowSelection = selectBestTrackCandidate(
    [
      { id: 'wrong1', uri: 'spotify:track:wrong1', name: 'Yellow', artists: ['Other Artist'], popularity: 95 },
      { id: 'live1', uri: 'spotify:track:live1', name: 'Yellow - Live in Buenos Aires', artists: ['Coldplay'], popularity: 55 },
      { id: '3AJwUDP919kvQ9QcozQPxg', uri: 'spotify:track:3AJwUDP919kvQ9QcozQPxg', name: 'Yellow', artists: ['Coldplay'], album: 'Parachutes', popularity: 92 },
    ],
    'yellow',
    'coldplay'
  );
  assertTest(
    'selectBestTrackCandidate picks exact Coldplay "Yellow" over live version & unrelated artist',
    yellowSelection.status === 'resolved' && yellowSelection.track.id === '3AJwUDP919kvQ9QcozQPxg',
    yellowSelection
  );

  const ambiguousSelection = selectBestTrackCandidate(
    [
      { id: 'a1', uri: 'spotify:track:a1', name: 'Closer', artists: ['The Chainsmokers'], popularity: 88 },
      { id: 'a2', uri: 'spotify:track:a2', name: 'Closer', artists: ['Nine Inch Nails'], popularity: 85 },
    ],
    undefined,
    undefined,
    'closer'
  );
  assertTest(
    'selectBestTrackCandidate detects ambiguity when distinct artists tie closely',
    ambiguousSelection.status === 'ambiguous' && ambiguousSelection.candidates.length === 2,
    ambiguousSelection
  );

  const unrelatedOnlySelection = selectBestTrackCandidate(
    [
      { id: 'u1', uri: 'spotify:track:u1', name: 'Yellow', artists: ['Someone Else'], popularity: 90 },
    ],
    'yellow',
    'coldplay'
  );
  assertTest(
    'selectBestTrackCandidate rejects unrelated artist when artist is specified',
    unrelatedOnlySelection.status === 'not_found',
    unrelatedOnlySelection
  );

  // Spotify Service behavior checks (dependency-injected, zero OS calls)
  const missingInstallRes = await executeSpotifyMediaAction(
    { action: 'play_track', track: 'yellow', artist: 'coldplay', query: 'yellow coldplay' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => false,
      openSpotifyUri: async () => {
        throw new Error('Should not open URI when Spotify is not installed');
      },
      runSpotifyMediaFlag: async () => ({ running: false, hasWindow: false, success: false }),
    }
  );
  assertTest(
    'Missing Spotify installation handled gracefully without launching',
    missingInstallRes.success === false && missingInstallRes.details?.installed === false,
    missingInstallRes
  );

  const unauthRes = await executeSpotifyMediaAction(
    { action: 'play_track', track: 'yellow', artist: 'coldplay', query: 'yellow coldplay' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async () => {},
      runSpotifyMediaFlag: async () => ({ running: true, hasWindow: true, success: true }),
      resolveTrack: async () => ({ status: 'unauthenticated', configured: true }),
    }
  );
  assertTest(
    'Unauthenticated user receives clear sign-in guidance with playbackStarted=false',
    unauthRes.success === false &&
      unauthRes.details?.authenticated === false &&
      unauthRes.details?.playbackStarted === false &&
      unauthRes.message.includes('Connect Spotify'),
    unauthRes
  );

  let playedUris = [];
  const exactPlaybackRes = await executeSpotifyMediaAction(
    { action: 'play_track', track: 'yellow', artist: 'coldplay', query: 'yellow coldplay' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async () => {},
      runSpotifyMediaFlag: async () => ({ running: true, hasWindow: true, success: true }),
      resolveTrack: async () => ({
        status: 'resolved',
        score: 114,
        track: {
          id: '3AJwUDP919kvQ9QcozQPxg',
          uri: 'spotify:track:3AJwUDP919kvQ9QcozQPxg',
          name: 'Yellow',
          artists: ['Coldplay'],
          album: 'Parachutes',
        },
      }),
      startPlaybackByUri: async (uris) => {
        playedUris = uris;
        return { started: true, reason: 'ok', statusCode: 204, deviceId: 'dev-1' };
      },
    }
  );
  assertTest(
    'Resolved track triggers actual Web API playback and returns playbackStarted=true',
    exactPlaybackRes.success === true &&
      playedUris[0] === 'spotify:track:3AJwUDP919kvQ9QcozQPxg' &&
      exactPlaybackRes.details?.trackId === '3AJwUDP919kvQ9QcozQPxg' &&
      exactPlaybackRes.details?.playbackStarted === true &&
      exactPlaybackRes.message === 'Playing "Yellow" by Coldplay on Spotify.',
    exactPlaybackRes
  );

  let openedUriPremium = '';
  const premiumRequiredRes = await executeSpotifyMediaAction(
    { action: 'play_track', track: 'yellow', artist: 'coldplay', query: 'yellow coldplay' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async (uri) => {
        openedUriPremium = uri;
      },
      runSpotifyMediaFlag: async () => ({ running: true, hasWindow: true, success: true }),
      resolveTrack: async () => ({
        status: 'resolved',
        score: 114,
        track: {
          id: '3AJwUDP919kvQ9QcozQPxg',
          uri: 'spotify:track:3AJwUDP919kvQ9QcozQPxg',
          name: 'Yellow',
          artists: ['Coldplay'],
        },
      }),
      startPlaybackByUri: async () => ({ started: false, reason: 'premium_required', statusCode: 403 }),
    }
  );
  assertTest(
    'Spotify Premium limitation (403) opens exact track URI and reports honestly (playbackStarted=false)',
    premiumRequiredRes.success === false &&
      openedUriPremium === 'spotify:track:3AJwUDP919kvQ9QcozQPxg' &&
      premiumRequiredRes.details?.playbackStarted === false &&
      premiumRequiredRes.details?.reason === 'premium_required' &&
      !premiumRequiredRes.message.toLowerCase().startsWith('playing '),
    premiumRequiredRes
  );

  const ambiguousExecRes = await executeSpotifyMediaAction(
    { action: 'play_query', query: 'closer' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async () => {},
      runSpotifyMediaFlag: async () => ({ running: true, hasWindow: true, success: true }),
      resolveTrack: async () => ({
        status: 'ambiguous',
        candidates: [
          { id: 'a1', uri: 'spotify:track:a1', name: 'Closer', artists: ['The Chainsmokers'] },
          { id: 'a2', uri: 'spotify:track:a2', name: 'Closer', artists: ['Nine Inch Nails'] },
        ],
      }),
    }
  );
  assertTest(
    'Ambiguous track lookup asks for clarification instead of playing an unrelated track',
    ambiguousExecRes.success === false &&
      ambiguousExecRes.details?.ambiguous === true &&
      ambiguousExecRes.details?.playbackStarted === false,
    ambiguousExecRes
  );

  const notRunningPauseRes = await executeSpotifyMediaAction(
    { action: 'pause' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async () => {},
      runSpotifyMediaFlag: async () => ({ running: false, hasWindow: false, success: false }),
    }
  );
  assertTest(
    'Pause when Spotify is not running returns honest non-running error',
    notRunningPauseRes.success === false && notRunningPauseRes.details?.running === false,
    notRunningPauseRes
  );

  let sentFlag = '';
  const runningNextRes = await executeSpotifyMediaAction(
    { action: 'next' },
    {
      isMockMode: () => false,
      isSpotifyInstalled: () => true,
      openSpotifyUri: async () => {},
      runSpotifyMediaFlag: async (flag) => {
        sentFlag = flag;
        return { running: true, hasWindow: true, success: true };
      },
    }
  );
  assertTest(
    'Next track sends --spotify-next when Spotify is running',
    runningNextRes.success === true && sentFlag === '--spotify-next',
    { sentFlag, runningNextRes }
  );

  console.log('\n' + '='.repeat(60));
  console.log(`UNIT TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('='.repeat(60));

  if (failed > 0) {
    process.exit(1);
  }
}

runUnitTests().catch((err) => {
  console.error('Unit tests crashed:', err);
  process.exit(1);
});
