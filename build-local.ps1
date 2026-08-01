# Music Party Local Build Script
# Requirements: Node.js, Go, Wails CLI, pkg (npm install -g pkg)

echo "--- 1. Building Frontend ---"
cd music-party-web
npm install
npm run build
cd ..

echo "--- 2. Building TypeScript Backend ---"
cd backend
npm install
npm run build
npm run bundle
cd ..

echo "--- 3. Building Netease API ---"
# Assuming api-enhanced is at E:\Develop\Code\api-enhanced as per context
cd E:\Develop\Code\api-enhanced
npm install
npx pkg . -t node18-win-x64 -o $PSScriptRoot/launcher/bin/netease-api.exe
cd $PSScriptRoot

echo "--- 4. Preparing Launcher Assets ---"
if (-Not (Test-Path "launcher/bin")) { mkdir launcher/bin }
if (-Not (Test-Path "launcher/bin/node")) { mkdir launcher/bin/node }
if (-Not (Test-Path "launcher/bin/static")) { mkdir launcher/bin/static }

# 复制后端单文件 Bundle
Copy-Item backend/dist-bundle/server.cjs launcher/bin/server.cjs
# 复制前端构建产物 (STATIC_DIR)
Copy-Item -Recurse music-party-web/dist/* launcher/bin/static/
# Node 运行时 (如未安装，请从 https://nodejs.org/dist/v22.11.0/node-v22.11.0-win-x64.zip 解压 node.exe 放入 launcher/bin/node/)
if (-Not (Test-Path "launcher/bin/node/node.exe")) {
    echo "WARNING: launcher/bin/node/node.exe 不存在，请从 https://nodejs.org/dist/v22.11.0/node-v22.11.0-win-x64.zip 解压 node.exe 放入 launcher/bin/node/"
}

echo "--- 5. Building Wails Launcher ---"
cd launcher
wails build -platform windows/amd64
cd ..

echo "DONE! Your EXE is at: launcher/build/bin/MusicParty.exe"
