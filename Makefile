.PHONY: install patch start android ios web lint lint-fix format typecheck test test-watch test-coverage emulator audit check clean

# --- Setup ---

install:
	npm install --legacy-peer-deps
	@[ -f google-credentials.ts ] || { cp google-credentials.ts.example google-credentials.ts && echo "Created google-credentials.ts from google-credentials.ts.example (Drive sync stays off until you add real client IDs)."; }
	$(MAKE) patch

patch:
	@echo "Patching foojay-resolver for Gradle 9 compatibility..."
	@sed -i 's/foojay-resolver-convention").version("0.5.0")/foojay-resolver-convention").version("1.0.0")/' \
		node_modules/@react-native/gradle-plugin/settings.gradle.kts 2>/dev/null || true

# --- Run ---

start:
	npx expo start

android: patch
	JAVA_TOOL_OPTIONS="$${JAVA_TOOL_OPTIONS:+$${JAVA_TOOL_OPTIONS} }--enable-native-access=ALL-UNNAMED" npx expo run:android

ios: patch
	npx expo run:ios

web:
	npx expo start --web

emulator:
	@emulator -list-avds | head -1 | grep -q . || { echo "No AVDs found. Create one in Android Studio Device Manager."; exit 1; }
	@echo "Starting emulator: `emulator -list-avds | head -1`"
	@emulator -avd "`emulator -list-avds | head -1`" &

# --- Quality ---

lint:
	npx eslint . --ext .ts,.tsx

lint-fix:
	npx eslint . --ext .ts,.tsx --fix

format:
	npx prettier --write "**/*.{ts,tsx,json,md}"

format-check:
	npx prettier --check "**/*.{ts,tsx,json,md}"

typecheck:
	npx tsc --noEmit

test:
	npx jest

test-watch:
	npx jest --watch

test-coverage:
	npx jest --coverage

audit:
	npm audit --omit=dev

check: lint typecheck test

# --- Clean ---

clean:
	rm -rf android ios dist .expo coverage
