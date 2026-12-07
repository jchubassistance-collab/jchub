# Bot Telegram de rédaction JcHub

Le bot `@JcHubRedactionBot` est séparé de `@jchub_bot` et du bot Auto-Repair. Il reçoit un article par étapes et l’enregistre comme brouillon dans **Admin → Contenu**. Il ne publie rien et n’offre aucun accès à l’administration.

## Variables d’environnement

- `TELEGRAM_WRITER_BOT_TOKEN` : jeton secret fourni par BotFather.
- `TELEGRAM_WRITER_BOT_USERNAME` : nom public, par exemple `JcHubRedactionBot` (sans `@`).
- `TELEGRAM_WRITER_ALLOWED_USER_IDS` : identifiants Telegram numériques autorisés, séparés par des virgules.

Le token et la liste d’identifiants doivent être configurés comme secrets sur l’hébergement. Ne pas les ajouter au dépôt.

## Mise en service

1. Ajouter le token et le nom d’utilisateur dans l’environnement de déploiement, en laissant temporairement la liste d’identifiants vide.
2. Déployer JcHub pour rendre disponible `/api/telegram-writer/webhook`.
3. Depuis un environnement de confiance contenant ces variables dans `.env`, lancer `npm run telegram-writer:setup`. Cette commande enregistre le webhook auprès de Telegram.
4. Le rédacteur ouvre le bot, envoie `/start`, puis `/mon_id`. Il transmet le nombre affiché au propriétaire de JcHub.
5. Ajouter cet identifiant à `TELEGRAM_WRITER_ALLOWED_USER_IDS`, puis redéployer.

La commande d’installation configure l’URL publique du webhook et les commandes du bot. Elle ne doit être exécutée qu’après le déploiement de la route.

## Parcours du rédacteur

Le rédacteur envoie `/nouvel_article`, puis le titre, le résumé, une catégorie de la liste proposée et le texte. Le texte peut être envoyé en plusieurs messages ; `/terminer` enregistre le brouillon et `/annuler` abandonne la saisie. Les messages de groupe et les comptes absents de la liste autorisée sont ignorés ou refusés.

Le bot conserve le brouillon et l’état de saisie dans Firestore. Les images, l’édition d’un brouillon déjà soumis et sa publication ne font pas partie de cette première version.
