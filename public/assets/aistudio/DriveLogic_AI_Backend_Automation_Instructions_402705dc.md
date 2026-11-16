# System Instructions & Action Plan: DriveLogic AI Backend Automation

## 1. Project Context & Stack Analysis
**Application Name:** DriveLogic AI  
**Architecture:** Hybrid Mobile Application built with Capacitor (Ionic Runtime) and native Android components.

### Core Stack & Key Files:
- **Frontend Framework:** Web bundle compiled via Vite/Webpack (`assets/public/index.html`, `assets/public/assets/index-B9Z6n8vn.js`, `assets/public/assets/index-D7Wn5MtH.css`).
- **Runtime Bridge:** Capacitor (`assets/capacitor.config.json`, `assets/capacitor.plugins.json`).
- **Native Android Configuration:** `AndroidManifest.xml` (app permissions, services, activities).
- **Native Components & Libraries:**
  - **Local Persistence:** AndroidX `room` (SQLite ORM).
  - **Background Task Scheduling:** AndroidX `work-runtime` (`WorkManager`).
  - **Asynchronous Execution:** `kotlinx-coroutines`.
  - **UI / Support:** `appcompat`, `coordinatorlayout`, `activity`, `fragment`, `lifecycle`.

---

## 2. Objective
Automate the synchronization, API deployment, environment management, and continuous integration (CI/CD) pipelines between the **DriveLogic AI** backend and the Capacitor-based Android client (`.apk` and `.aab` builds).

---

## 3. Required Actionable Implementation Steps

### Step 1: Environment Variable & Dynamic API Injection
Prevent manual URL updates across development, staging, and production environments by tying Vite environment configurations to Capacitor build hooks.

1. Create environment files in the frontend root: `.env.development`, `.env.staging`, `.env.production`.
2. Define `VITE_API_BASE_URL` in each environment file.
3. Update `package.json` scripts to automatically sync Capacitor after building:
   ```json
   {
     "scripts": {
       "build:staging": "vite build --mode staging && npx cap sync android",
       "build:prod": "vite build --mode production && npx cap sync android"
     }
   }
   ```

---

### Step 2: Automated API Contract & Client SDK Generation
Prevent backend breaking changes from destabilizing existing mobile clients (which require Play Store review delays).

1. Configure the backend (Node.js / Python / Go) to auto-generate and export an **OpenAPI 3.0 / Swagger** spec on build or deployment.
2. Integrate `@openapitools/openapi-generator-cli` into the frontend build pipeline.
3. Automatically build type-safe TypeScript models and client SDKs prior to compiling web assets.

---

### Step 3: End-to-End CI/CD Pipeline Configuration (GitHub Actions)
Establish an automated CI/CD pipeline to compile web assets, sync native Capacitor projects, and build signed Android release binaries (`.apk` and `.aab`).

Place the following workflow file in `.github/workflows/mobile-backend-pipeline.yml`:

```yaml
name: DriveLogic AI - Mobile & Backend CI/CD Pipeline

on:
  push:
    branches: [ main, staging ]
  workflow_dispatch:

jobs:
  build-and-sync:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout Code Repository
        uses: actions/checkout@v4

      - name: Setup Node.js Environment
        uses: actions/setup-node@v4
        with:
          node-version: 18
          cache: 'npm'

      - name: Install Dependencies & Build Web Assets
        run: |
          npm ci
          npm run build

      - name: Sync Capacitor Android Project
        run: npx cap sync android

      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: 'zulu'
          java-version: '17'

      - name: Grant Execute Permission for Gradle Wrapper
        run: chmod +x android/gradlew

      - name: Build Android Release Artifacts (APK & AAB)
        run: |
          cd android
          ./gradlew assembleRelease
          ./gradlew bundleRelease

      - name: Upload APK & AAB Artifacts
        uses: actions/upload-artifact@v4
        with:
          name: drivelogic-build-artifacts
          path: |
            android/app/build/outputs/apk/release/
            android/app/build/outputs/bundle/release/
```

---

## 4. Next Implementation Directives
When initialized with this context, execute the following priority tasks:
1. Validate or establish WebSocket / gRPC real-time streaming connections for live driving telemetry.
2. Automate version code auto-incrementing in `android/app/build.gradle`.
3. Set up automated Play Store Internal Testing deployments via Fastlane or GitHub Actions.
