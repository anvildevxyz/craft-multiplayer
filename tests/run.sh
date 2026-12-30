#!/bin/bash
# Runs the plugin's tests in the Craft 6 project that has this plugin in plugins/. From the plugin folder:
#
#   E2E_PASSWORD=… tests/run.sh setup            test content (fields, News, entries, drafts) and test users
#   E2E_PASSWORD=… tests/run.sh setup multisite  a second site, and the user e2e-siteone
#   E2E_PASSWORD=… tests/run.sh all              every suite, on the shared draft and on the live entry
#   E2E_PASSWORD=… tests/run.sh draft <suite.mjs> [ENV=…]   one suite on the shared draft (reset first)
#   E2E_PASSWORD=… tests/run.sh live <suite.mjs> [ENV=…]    one suite on the live entry (reset first)
#   E2E_PASSWORD=… tests/run.sh publish | apply | discard | revoke | moderate | index | full | reliability | fallback | idle | carets | locks | endclaim | watch | follow | authors | comments | outside | ckentries | nested | security | protected | race | elements | multisite | load | diagnostics
#   E2E_PASSWORD=… URL_A=… URL_B=… tests/run.sh multiserver | octane-settings   the same site on two servers
#                  tests/run.sh php | pest | unit
#
# The test users e2e-a, e2e-b (admins), e2e-viewer (view only) and e2e-editor (editor of News) share the
# password in E2E_PASSWORD. The suites find the e2e entry (slug "multiplayer-e2e") and its draft ("E2E
# session") themselves; E2E_ENTRY and E2E_DRAFT override them. Other variables: PROJECT (the project root; default: the first
# folder above the plugin with an `artisan` file), RUN (how to run PHP in the project; default
# `ddev exec`, empty for a local PHP), CRAFT_URL (the site URL; default: the project's app.url), BROWSER.
#
# `ddev exec` can run a full `ddev start` first (for example when the DDEV router cannot bind a port that
# another project uses). That restarts the web container and stops processes in it. To run in a container
# that is already running, without DDEV's checks:
#   RUN="docker exec -u $(id -u) -w /var/www/html ddev-<project>-web" tests/run.sh php
#
# `pest` runs the Pest suite (tests/Feature) on a fresh Craft install in the database multiplayer_test (see
# phpunit.xml and tests/README.md); it needs `composer install` in the plugin folder.
# `php` is the same as `pest`. `php`, `pest` and `all` end with exit code 1 when a test fails.

PLUGIN_ABS="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "$PROJECT" ]; then
    PROJECT="$PLUGIN_ABS"
    while [ "$PROJECT" != / ] && [ ! -f "$PROJECT/artisan" ]; do PROJECT="$(dirname "$PROJECT")"; done
fi
[ -f "$PROJECT/artisan" ] || { echo "No Laravel project above $PLUGIN_ABS. Set PROJECT."; exit 1; }
cd "$PROJECT" || exit 1
PLUGIN="${PLUGIN_ABS#"$PROJECT"/}"
F="$PLUGIN/tests/fixtures"
RUN="${RUN-ddev exec}"
E=${E2E_ENTRY:-}; D=${E2E_DRAFT:-}; RELATED=; ASSET=
needpw() { [ -n "$E2E_PASSWORD" ] || { echo "Set E2E_PASSWORD (the password of the test users)."; exit 1; }; }
FAILED=0

# php <fixture or test file> [VAR=value …]: runs a PHP file in the project with tinker.
php_run() { local file=$1; shift; $RUN env E2E_ENTRY="$E" E2E_DRAFT="$D" E2E_PASSWORD="$E2E_PASSWORD" "$@" php artisan tinker --execute="require '$file';" 2>&1; }
# A fixture's result: its one line that starts with "@e2e " (e2eOut() in tests/fixtures/e2e-target.php),
# without the marker. Warnings and notices that PHP prints around it do not matter. The suites read it
# with fixture() in tests/e2e/helpers.mjs.
result() { sed -n 's/^@e2e //p' | tail -1; }
# A command line that runs a fixture, for the suites' *_CHECK and STATE variables (they run it themselves).
cmd() { echo "cd $PROJECT && $RUN env E2E_ENTRY=$E E2E_DRAFT=$D $1 php artisan tinker --execute=\"require '$F/$2';\" 2>&1"; }
reset() { php_run "$F/draft-reset.php" >/dev/null; }
resetLive() { php_run "$F/draft-reset.php" LIVE=1 >/dev/null; }
# The IDs of the e2e entry, its draft and the related entry, and the site URL, from the project (e2e-ids.php).
ids() {
    local json; json="$(php_run "$F/e2e-ids.php" | result)"
    [ -n "$json" ] || { echo "No e2e entry in the project: run tests/run.sh setup."; php_run "$F/e2e-ids.php" | tail -5; exit 1; }
    eval "$(node -e 'const j = JSON.parse(process.argv[1]); console.log(`E=${j.entry} D=${j.draft} RELATED=${j.related ?? ""} ASSET=${j.asset ?? ""}`)' "$json")"
    [ -n "$CRAFT_URL" ] || CRAFT_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).url ?? "")' "$json")"
    SLUG="$E-multiplayer-e2e"
}
# summ: one line per failed check, the "skipped:" line of a suite that skips, and the number of passed
# checks. Exit code 1 when a check failed, the suite stopped with an error, or no check passed and the
# suite did not skip (a suite that crashes before its first check).
summ() { cut -c1-300 | awk '
    /^PASS/ { p++; next }
    /^node:internal/ { f++; crash = 8; print; next }
    crash > 0 && NF && !/^ +at / { print; crash--; next }
    /^FAIL|^[A-Za-z]*Error[: ]|^env:| failed\.$/ { f++; print; next }
    /skipped:/ { s++; print; next }
    /checks/ { print }
    END { print p+0" passed"; exit (f > 0 || (p == 0 && s == 0)) }'; }
# The last line of the output (race), and the summary of the unit tests (node --test: the failed files,
# and the numbers of passed and failed files). Exit code 0: the part's own exit code tells if it failed.
last() { tail -1; }
unitsumm() { grep -E '^✖|^ℹ (pass|fail) ' || true; }
# part <label> <filter> <command…>: one part of `all`. It runs the command, filters its output, and sets
# FAILED when the command ends with a non-zero exit code or the filter (summ) finds a failure.
part() {
    local label=$1 filter=$2; shift 2
    echo "== $label"
    "$@" 2>&1 | $filter
    local codes=("${PIPESTATUS[@]}")
    [ "${codes[0]}" = 0 ] || echo "exit code ${codes[0]}"
    [ "${codes[0]}" = 0 ] && [ "${codes[1]}" = 0 ] || FAILED=1
}
# suite [VAR=value …] <command…>: runs a command in the plugin folder with the variables of the suites.
# Each value goes to the suite as it is (no word splitting, no glob).
suite() {
    local vars=(CRAFT_URL="$CRAFT_URL" RELATED_ID="$RELATED" ENTRY_PATH="/admin/content/entries/news/$SLUG" CRAFT_PASSWORD="$E2E_PASSWORD" USER_A=e2e-a USER_B=e2e-b VIEWER=e2e-viewer)
    (cd "$PLUGIN" && env "${vars[@]}" "$@")
}

draft() { needpw; local s=$1; shift; local saved; saved="$(cmd '' draft-fields.php)"; [ "$s" = coedit.mjs ] && saved="$(cmd '' draft-body.php)"
    reset; suite DRAFT_PATH="/admin/content/entries/news/$SLUG?draftId=$D" \
        IDS="$(cmd '' ids.php)" SAVED_CHECK="$saved" CARD_CHECK="$(cmd 'CARD_ID={id}' card-fields.php)" "$@" node "tests/e2e/$s"; }
live() { needpw; local s=$1; shift; local saved; saved="$(cmd 'LIVE=e2e-a' draft-fields.php)"; [ "$s" = coedit.mjs ] && saved="$(cmd 'LIVE=e2e-a' draft-body.php)"
    resetLive; suite DRAFT_PATH="/admin/content/entries/news/$SLUG" \
        IDS="$(cmd '' ids.php)" SAVED_CHECK="$saved" CARD_CHECK="$(cmd 'LIVE=1 CARD_ID={id}' card-fields.php)" "$@" node "tests/e2e/$s"; }
publish() { needpw; resetLive; suite STATE="$(cmd '' entry-state.php)" node tests/e2e/publish.mjs; }
# The suite applies the draft that it makes. When it fails before that, the draft stays: delete it.
apply() { needpw; resetLive; suite MAKE_DRAFT="$(cmd '' make-draft.php)" STATE="$(cmd '' entry-state.php)" node tests/e2e/apply.mjs; local s=$?
    php_run "$F/make-draft.php" CLEAN=1 >/dev/null; return $s; }
discard() { needpw; resetLive; suite DRAFTS="$(cmd '' provisional-state.php)" node tests/e2e/discard.mjs; local s=$?; resetLive; return $s; }
# e2e-editor gets the co-edit permission back after the suite, also when the suite stops after the revoke.
revoke() { needpw; resetLive; suite REVOKE="$(cmd '' editor-permissions.php)" RESTORE="$(cmd 'CO_EDIT=1' editor-permissions.php)" node tests/e2e/revoke.mjs; local s=$?
    php_run "$F/editor-permissions.php" CO_EDIT=1 >/dev/null; return $s; }
# A moderator ends the session. e2e-editor gets the co-edit permission first.
moderate() { needpw; resetLive; suite RESTORE="$(cmd 'CO_EDIT=1' editor-permissions.php)" node tests/e2e/moderate.mjs; local s=$?; resetLive; return $s; }
# The entry index shows the avatars of the users who edit an entry.
index() { needpw; resetLive; suite ENTRY_ID="$E" node tests/e2e/index.mjs; local s=$?; resetLive; return $s; }
# The editor limit of a room: e2e-editor gets the co-edit permission first; the limit goes after the suite.
full() { needpw; resetLive; php_run "$F/editor-permissions.php" CO_EDIT=1 >/dev/null
    suite LIMIT_TWO="$(cmd 'MAX=2' max-editors.php)" node tests/e2e/full.mjs; local s=$?
    php_run "$F/max-editors.php" MAX= >/dev/null; resetLive; return $s; }
multisite() { needpw; resetLive; suite SITE_ONLY_USER=e2e-siteone node tests/e2e/multisite.mjs; local s=$?; resetLive; return $s; }
security() { needpw; resetLive; suite node tests/e2e/security.mjs; }
# The "Test connection" button of the plugin settings.
diagnostics() { needpw; suite node tests/e2e/diagnostics.mjs; }
# Protected fields: the summary read-only, then hidden for the editor. KIND=… runs one. The
# field gets no condition after the suite, also when it stops early.
protected() { needpw; php_run "$F/editor-permissions.php" CO_EDIT=1 >/dev/null; local s=0 kind
    for kind in ${KIND:-readonly hidden}; do reset
        suite DRAFT_PATH="/admin/content/entries/news/$SLUG?draftId=$D" KIND="$kind" CONDITION="$(cmd 'FIELD=summary KIND={kind}' field-condition.php)" \
            STATE="$(cmd '' draft-fields.php)" node tests/e2e/protected.mjs || s=1
    done
    php_run "$F/field-condition.php" FIELD=summary KIND= >/dev/null; reset; return $s; }
reliability() { needpw; resetLive; suite node tests/e2e/reliability.mjs; local s=$?; resetLive; return $s; }
fallback() { needpw; resetLive; suite node tests/e2e/fallback.mjs; local s=$?; resetLive; return $s; }
idle() { needpw; resetLive; suite node tests/e2e/idle.mjs; local s=$?; resetLive; return $s; }
carets() { needpw; resetLive; suite node tests/e2e/carets.mjs; local s=$?; resetLive; return $s; }
locks() { needpw; resetLive; suite node tests/e2e/locks.mjs; local s=$?; resetLive; return $s; }
endclaim() { needpw; resetLive; suite RESTORE="$(cmd 'CO_EDIT=1' editor-permissions.php)" node tests/e2e/end-claim.mjs; local s=$?; resetLive; return $s; }
watch() { needpw; resetLive; suite WATCH_ON="$(cmd 'ON=1' watch-role.php)" WATCH_OFF="$(cmd 'ON=0' watch-role.php)" node tests/e2e/watch.mjs; local s=$?
    php_run "$F/watch-role.php" ON=0 >/dev/null; resetLive; return $s; }
follow() { needpw; resetLive; suite node tests/e2e/follow.mjs; local s=$?; resetLive; return $s; }
authors() { needpw; resetLive; suite STATE="$(cmd '' entry-state.php)" node tests/e2e/authors.mjs; local s=$?; resetLive; return $s; }
# Anchored comments: the suite turns the setting on, and off again after it.
comments() { needpw; resetLive; php_run "$F/comments.php" SET=1 >/dev/null
    suite ANCHORS="$(cmd '' comments.php)" STATE="$(cmd '' entry-state.php)" DELETE_COMMENT="$(cmd 'DELETE={id}' comments.php)" node tests/e2e/comments.mjs; local s=$?
    php_run "$F/comments.php" SET=0 >/dev/null; resetLive; return $s; }
outside() { needpw; reset; resetLive; suite DRAFT_PATH="/admin/content/entries/news/$SLUG?draftId=$D" \
    OUTSIDE_LIVE="$(cmd 'TARGET=live CHANGE={change}' outside-change.php)" OUTSIDE_DRAFT="$(cmd 'TARGET=draft CHANGE={change}' outside-change.php)" \
    LIVE_STATE="$(cmd 'LIVE=e2e-a' draft-fields.php)" LIVE_STATE_B="$(cmd 'LIVE=e2e-b' draft-fields.php)" DRAFT_STATE="$(cmd '' draft-fields.php)" \
    NATIVE_STATE="$(cmd '' native-fields.php)" NATIVE_STATE_A="$(cmd 'LIVE=e2e-a' native-fields.php)" node tests/e2e/outside.mjs; local s=$?; reset; resetLive; return $s; }
# Nested entries inside CKEditor: a live entry and the shared draft.
ckentries() { needpw; local s=0; resetLive; suite KIND=live STATE="$(cmd '' cke-entries.php)" node tests/e2e/cke-entries.mjs || s=1
    reset; suite KIND=draft PAGE_PATH="/admin/content/entries/news/$SLUG?draftId=$D" STATE="$(cmd '' cke-entries.php)" node tests/e2e/cke-entries.mjs || s=1
    reset; resetLive; return $s; }
# A nested entry (a block of the field `blocks`) on its own edit page.
nested() { needpw; resetLive; suite STATE="$(cmd '' entry-state.php)" CARD="$(cmd 'CARD_ID={id}' card-fields.php)" \
    CHANGE="$(cmd 'CARD_ID={id} TEXT={text}' nested-change.php)" node tests/e2e/nested.mjs; local s=$?; resetLive; return $s; }
# Two servers of the same site (Octane workers, or two `php artisan serve`): URL_A and URL_B.
twoservers() { [ -n "$URL_A" ] && [ -n "$URL_B" ] || { echo "Set URL_A and URL_B: the same site on two servers."; return 1; }; }
multiserver() { needpw; twoservers || return 1; resetLive; suite URL_A="$URL_A" URL_B="$URL_B" node tests/e2e/multiserver.mjs; local s=$?; resetLive; return $s; }
octane_settings() { needpw; twoservers || return 1; suite URL_A="$URL_A" URL_B="$URL_B" SET_RATE="$(cmd 'RATE={rate}' set-rate.php)" node tests/e2e/octane-settings.mjs; local s=$?; php_run "$F/set-rate.php" RATE= >/dev/null; return $s; }
race() { needpw; suite RESET="$(cmd 'LIVE=1' draft-reset.php)" ROUNDS=${ROUNDS:-5} node tests/e2e/race.mjs; }
load() { needpw; reset; php_run "$F/draft-large.php" PARAGRAPHS=${PARAGRAPHS:-300} | grep '^body:'
    suite DRAFT_PATH="/admin/content/entries/news/$SLUG?draftId=$D" "$@" node tests/e2e/load.mjs; local s=$?; reset; return $s; }
elements() { needpw
    php_run "$F/set-language.php" LANG_=de >/dev/null
    suite ASSET_PATH="/admin/assets/edit/$ASSET" PROFILE=e2e-editor VIEWER_LANG=de node tests/e2e/elements.mjs; local s=$?
    php_run "$F/set-language.php" >/dev/null; return $s; }

unit() { (cd "$PLUGIN" && npm run test:unit); }
# The Pest suite runs in the project's PHP (PHP 8.5), from the plugin folder.
pest() { $RUN sh -c "cd '$PLUGIN' && vendor/bin/pest --compact"; }

setup() {
    needpw
    if [ "$1" = multisite ]; then
        php_run "$F/seed.php" SEEDER=MultiSiteSeeder
        php_run "$F/make-siteone.php" | grep "^e2e-siteone:"
        return
    fi
    php_run "$F/seed.php"
    php_run "$F/users.php" | grep -vE '^\s*$'
    echo "The Assets field needs: php artisan storage:link"
}

# Every suite needs the IDs of the test content. setup makes the content first; php, unit and the help need none.
case "$1" in setup | php | pest | unit | '') ;; *) ids ;; esac

case "$1" in
    setup) shift; setup "$@" ;;
    draft) shift; draft "$@" ;;
    live) shift; live "$@" ;;
    load) shift; load "$@" ;;
    elements) elements ;;
    publish) publish ;; apply) apply ;; discard) discard ;; revoke) revoke ;; moderate) moderate ;; index) index ;; full) full ;; multisite) multisite ;; race) race ;; security) security ;; protected) protected ;; diagnostics) diagnostics ;;
    reliability) reliability ;; fallback) fallback ;; idle) idle ;; carets) carets ;; locks) locks ;; endclaim) endclaim ;; watch) watch ;; follow) follow ;; authors) authors ;; comments) comments ;; outside) outside ;; ckentries) ckentries ;; nested) nested ;; multiserver) multiserver ;; octane-settings) octane_settings ;;
    php | pest) pest ;;
    unit) unit ;;
    all)
        needpw
        for s in all-fields.mjs slideout.mjs fields.mjs burst.mjs coedit.mjs; do part "draft: $s" summ draft $s; done
        for s in all-fields.mjs slideout.mjs fields.mjs burst.mjs coedit.mjs; do part "live: $s" summ live $s; done
        part "draft: extension.mjs" summ draft extension.mjs
        for s in elements publish apply discard revoke moderate index full reliability fallback idle carets locks endclaim watch follow authors comments outside ckentries nested security protected diagnostics; do part $s summ $s; done
        if [ -n "$URL_A" ] && [ -n "$URL_B" ]; then part multiserver summ multiserver; fi
        part race last race
        # The Pest suite needs the plugin's dev dependencies (composer install in the plugin folder).
        if [ -x "$PLUGIN/vendor/bin/pest" ]; then part php cat pest; else echo "== php: skipped (no vendor/bin/pest)"; fi
        part unit unitsumm unit
        exit $FAILED ;;
    *) sed -n '2,/^$/p' "$PLUGIN_ABS/tests/run.sh" ;;
esac
