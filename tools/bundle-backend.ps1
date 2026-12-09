# Builds the NestJS backend into one ES module that the app backend starts.
#
# - npm packages are bundled in; native packages (argon2) and packages that are
#   only lazily loaded by optional Nest integrations stay external.
# - The output (main.js) is copied into vendor/app together with its templates
#   and the argon2 prebuilds; vendor/app is then shipped via backend.files.
$ErrorActionPreference = 'Stop'
$env:Path = "$HOME\.bun\bin;$env:Path"

$root = Split-Path -Parent $PSScriptRoot
$backend = Join-Path $root 'upstream\packages\hoppscotch-backend'
$outDir = Join-Path $root '.dev\bundle\out'

$externals = @(
  'argon2',
  'pg-native',
  '@css-inline/css-inline',
  '@apollo/gateway',
  '@apollo/subgraph',
  '@as-integrations/fastify',
  '@mikro-orm/core',
  '@nestjs/microservices',
  '@nestjs/mongoose',
  '@nestjs/sequelize',
  '@nestjs/typeorm',
  '@nestjs/websockets',
  'ts-morph'
)

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Get-ChildItem $outDir -Force | Remove-Item -Recurse -Force

Push-Location $backend
try {
  # The compiler leaves `require("src/utils")` behind; bun would resolve those
  # back to the TypeScript sources. tools/rewrite-absolute-requires.mjs turns
  # them into relative paths inside dist first.
  node (Join-Path $root 'tools\rewrite-absolute-requires.mjs') (Join-Path $backend 'dist')
  if ($LASTEXITCODE -ne 0) { throw "could not rewrite the absolute imports in dist" }

  $args = @('build', 'dist/src/main.js', '--target=node', "--outdir=$outDir")
  foreach ($e in $externals) { $args += "--external=$e" }
  & bun @args
  if ($LASTEXITCODE -ne 0) { throw "bun build failed" }
} finally {
  Pop-Location
}

$target = Join-Path $root 'vendor\app'
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item (Join-Path $outDir 'main.js') (Join-Path $target 'main.js') -Force
Copy-Item (Join-Path $backend 'dist\mailer\templates') (Join-Path $target 'templates') -Recurse -Force
Write-Output "backend bundle -> $target"