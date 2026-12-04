/**
 * Steps of .github/workflows/auto-repair-deploy.yml that are more than one command:
 *   gate    — the pull request is an open auto-repair, still on the commit approved, and either
 *             routed "auto" or approved by the admin on Telegram;
 *   health  — after the production deployment, the main pages answer for a few minutes;
 *   report  — tells the admin on Telegram how it ended (deployed, blocked, rolled back).
 * Env: PR, SHA, GH_TOKEN, GITHUB_REPOSITORY, AUTOREPAIR_TELEGRAM_BOT_TOKEN, admin ids; for health
 * AUTOREPAIR_SITE_URL (https://jchub.dev by default); for report the outcomes of the steps.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { REPAIR_MESSAGES, notifyAdmins } from '../../lib/auto-repair/telegram.ts';

const env = process.env;
const REPO = env.GITHUB_REPOSITORY;
const runUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${REPO}/actions/runs/${env.GITHUB_RUN_ID || ''}`;
const fail = (message) => { console.error(`::error::${message}`); if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `🚫 ${message}\n`); process.exit(1); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const pr = String(env.PR || '').trim();
const sha = String(env.SHA || '').trim();

async function gate() {
  if (!/^\d{1,9}$/.test(pr) || !/^[0-9a-f]{40}$/.test(sha)) fail('Entrées invalides : pr doit être un numéro, sha un commit complet.');
  const data = JSON.parse(execFileSync('gh', ['pr', 'view', pr, '--repo', REPO, '--json', 'state,headRefOid,labels,baseRefName'], { encoding: 'utf8' }));
  const labels = data.labels.map((label) => label.name);
  if (data.state !== 'OPEN') fail(`La PR #${pr} n’est plus ouverte (${data.state}).`);
  if (!labels.includes('auto-repair')) fail(`La PR #${pr} n’est pas une réparation automatique.`);
  if (labels.includes('auto-repair/rejected')) fail(`La PR #${pr} a été refusée.`);
  if (data.headRefOid !== sha) fail(`La PR #${pr} a changé depuis l’approbation (${sha.slice(0, 7)} → ${data.headRefOid.slice(0, 7)}) : l’approbation ne couvre pas ce nouveau commit.`);
  if (!labels.includes('auto-repair/auto') && !labels.includes('auto-repair/approved')) fail(`La PR #${pr} attend encore l’approbation de l’admin.`);
  console.log(`PR #${pr} autorisée sur ${sha.slice(0, 7)} (${labels.join(', ')}).`);
}

/** 6 rounds, 30 s apart: a page fails when it answers 5xx or not at all; two failed rounds in a row = unhealthy. */
async function health() {
  const site = (env.AUTOREPAIR_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
  const paths = (env.AUTOREPAIR_HEALTH_PATHS?.split(',').map((path) => path.trim()).filter(Boolean)) || ['/', '/fr', '/en', '/fr/outils', '/fr/blog'];
  let failedRounds = 0;
  for (let round = 1; round <= 6; round += 1) {
    const problems = [];
    for (const path of paths) {
      try {
        const response = await fetch(`${site}${path}${path.includes('?') ? '&' : '?'}auto-repair-check=${Date.now()}`, { redirect: 'follow', signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'jchub-auto-repair-healthcheck' } });
        if (response.status >= 500) problems.push(`${path} → ${response.status}`);
      } catch (error) {
        problems.push(`${path} → ${error.name === 'TimeoutError' ? 'pas de réponse en 20 s' : error.message}`);
      }
    }
    console.log(`Contrôle ${round}/6 : ${problems.length ? problems.join(', ') : 'tout répond'}`);
    failedRounds = problems.length ? failedRounds + 1 : 0;
    if (failedRounds >= 2) {
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `problems=${problems.join(' ; ')}\n`);
      fail(`Production en mauvaise santé : ${problems.join(', ')}`);
    }
    if (round < 6) await sleep(30_000);
  }
}

/** Reads the outcomes of the workflow's steps (STEP_*), in order, and sends the matching message. */
async function report() {
  const steps = [
    ['STEP_GATE', 'Autorisation'],
    ['STEP_INSTALL', 'Installation des dépendances'],
    ['STEP_TYPES', 'Vérification des types'],
    ['STEP_LINT', 'Lint'],
    ['STEP_TESTS', 'Tests'],
    ['STEP_MERGE', 'Fusion dans main (conflit ou main a changé ?)'],
    ['STEP_BUILD', 'Build Vercel'],
    ['STEP_DEPLOY', 'Déploiement Vercel'],
  ];
  const deployed = env.STEP_DEPLOY === 'success';
  if (deployed && env.STEP_HEALTH === 'success') {
    await notifyAdmins(REPAIR_MESSAGES.deployed(Number(pr), env.DEPLOYMENT_URL || ''));
    return;
  }
  if (deployed) {
    const rolledBack = env.STEP_ROLLBACK === 'success';
    const reason = `${env.HEALTH_PROBLEMS || 'Le site ne répond pas correctement après le déploiement.'}${rolledBack ? '' : '\n\n⚠️ Le retour automatique a échoué : remets la version précédente à la main (vercel rollback).'}`;
    await notifyAdmins(REPAIR_MESSAGES.rolledBack(Number(pr), reason));
    return;
  }
  const failed = steps.find(([name]) => env[name] === 'failure');
  await notifyAdmins(REPAIR_MESSAGES.deployBlocked(Number(pr), failed ? `Étape en échec : ${failed[1]}.` : 'Le déploiement s’est arrêté avant la fin.', runUrl));
}

const commands = { gate, health, report };
const command = commands[process.argv[2]];
if (!command) fail(`Commande inconnue : ${process.argv[2]} (gate, health ou report).`);
await command();
