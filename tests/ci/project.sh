#!/bin/bash
# Makes a Craft 6 project for the end-to-end suites, with this plugin from a path repository. CI uses it
# (.github/workflows/ci.yml); it also works on a machine with PHP 8.5, Composer and a MySQL database.
#
#   tests/ci/project.sh <new project folder>
#
# Variables:
#   CRAFT_VERSION     craftcms/cms and craftcms/ckeditor version (default 6.0.0-beta.4)
#   APP_URL           the site URL (default http://127.0.0.1:8000)
#   DB_HOST, DB_PORT, DB_DATABASE, DB_USERNAME, DB_PASSWORD   an empty MySQL database
#   TRANSPORT         reverb (Laravel Reverb on REVERB_PORT, default 8080) or http (the HTTP relay)
#   ADMIN_PASSWORD    the password of the first user, "admin"
#
# After it: start the site (php artisan serve) and, for reverb, php artisan reverb:start. Then
# tests/run.sh setup with RUN= (empty) and PROJECT=<folder>.
set -euo pipefail

DIR="${1:?Give the new project folder.}"
PLUGIN="$(cd "$(dirname "$0")/../.." && pwd)"
CRAFT_VERSION="${CRAFT_VERSION:-6.0.0-beta.4}"
APP_URL="${APP_URL:-http://127.0.0.1:8000}"
TRANSPORT="${TRANSPORT:-reverb}"
REVERB_PORT="${REVERB_PORT:-8080}"

composer create-project craftcms/craft:6.x-dev "$DIR" --no-install --no-scripts --no-interaction --quiet
cd "$DIR"

composer config minimum-stability dev
composer config prefer-stable true
composer config repositories.multiplayer "{\"type\": \"path\", \"url\": \"$PLUGIN\", \"options\": {\"symlink\": true}}"
composer config allow-plugins.craftcms/plugin-installer true
packages=("craftcms/cms:$CRAFT_VERSION" "craftcms/ckeditor:$CRAFT_VERSION" "anvildev/craft-multiplayer:@dev" laravel/tinker)
[ "$TRANSPORT" = reverb ] && packages+=(laravel/reverb)
composer require --no-update "${packages[@]}"
cp .env.example .env
composer install --no-interaction --no-progress

# setenv KEY VALUE: replaces the line of KEY in .env, or adds it.
setenv() {
    if grep -q "^$1=" .env; then
        KEY="$1" VALUE="$2" php -r '$f = ".env"; file_put_contents($f, preg_replace("/^".preg_quote(getenv("KEY"), "/")."=.*$/m", getenv("KEY")."=".getenv("VALUE"), file_get_contents($f)));'
    else
        echo "$1=$2" >> .env
    fi
}
setenv APP_URL "$APP_URL"
setenv DB_CONNECTION mysql
setenv DB_HOST "${DB_HOST:-127.0.0.1}"
setenv DB_PORT "${DB_PORT:-3306}"
setenv DB_DATABASE "${DB_DATABASE:-craft}"
setenv DB_USERNAME "${DB_USERNAME:-db}"
setenv DB_PASSWORD "${DB_PASSWORD:-db}"
setenv CRAFT_EDITION pro
setenv CACHE_STORE file
php artisan key:generate --ansi

php artisan craft:install --no-interaction --username=admin --password="${ADMIN_PASSWORD:-ci-admin-password}" \
    --email=admin@example.com --siteName=Multiplayer --siteUrl="$APP_URL" --language=en-US

# The database cache store, as on most hosts (the HTTP relay keeps its rooms there). The starter has the
# migration of Laravel's cache table; Craft's install does not run it.
php artisan migrate --force
setenv CACHE_STORE database

if [ "$TRANSPORT" = reverb ]; then
    # The app keys first: install:broadcasting switches the connection to reverb, and a later artisan
    # command fails without them.
    setenv REVERB_APP_ID "ci$RANDOM"
    setenv REVERB_APP_KEY "$(php -r 'echo bin2hex(random_bytes(10));')"
    setenv REVERB_APP_SECRET "$(php -r 'echo bin2hex(random_bytes(10));')"
    php artisan install:broadcasting --reverb --without-node --no-interaction
    setenv BROADCAST_CONNECTION reverb
    setenv REVERB_HOST 127.0.0.1
    setenv REVERB_PORT "$REVERB_PORT"
    setenv REVERB_SCHEME http
    setenv REVERB_SERVER_PORT "$REVERB_PORT"
else
    setenv BROADCAST_CONNECTION log
    mkdir -p config/craft
    printf '%s\n' '<?php' "return ['transport' => 'http'];" > config/craft/multiplayer.php
fi

# Craft 6.0.0-beta.4 cuts HTML fields at 20 000 bytes on save (see docs/configuration.md, "Long rich text"). The coedit suite pastes
# 24 000 characters.
php -r '
$f = "app/Providers/AppServiceProvider.php";
$s = file_get_contents($f);
$line = "        \\CraftCms\\Cms\\Support\\Facades\\HtmlSanitizers::defaults(fn (\\Symfony\\Component\\HtmlSanitizer\\HtmlSanitizerConfig \$c) => \$c->withMaxInputLength(-1));\n";
$s = preg_replace("/(public function boot\(\): void\s*\{\n)/", "\$1".$line, $s, 1, $n);
$n === 1 || exit("AppServiceProvider: no boot() found\n");
file_put_contents($f, $s);
'

# Both plugins: CKEditor must be installed in Craft too, or Craft neither loads nor publishes its scripts.
php artisan tinker --execute="\$p = app(CraftCms\Cms\Plugin\Plugins::class); \$p->installPlugin('ckeditor'); \$p->installPlugin('multiplayer'); echo 'plugins installed', PHP_EOL;"
php artisan craft:setup:publish
php artisan storage:link
echo "Project ready: $DIR ($TRANSPORT)"
