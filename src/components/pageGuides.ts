export const pageGuides = {
  dashboard: {
    purpose: 'Repérer les échéances et la charge de travail du mois en cours.',
    how: 'Consultez les suivis prioritaires et leurs échéances, puis ouvrez Suivis pour mettre à jour les actions du client.',
  },
  profiles: {
    purpose: 'Voir qui prend en charge chaque portefeuille et quelles spécialités figurent sur sa fiche.',
    how: 'Repérez un Prime, puis consultez sa disponibilité, ses spécialités et ses clients associés. Pour mettre la fiche ou le portefeuille à jour, ouvrez Modifier.',
  },
  ownProfile: {
    purpose: 'Retrouver votre fiche Prime et le portefeuille de clients qui vous est confié.',
    how: 'Consultez votre disponibilité, vos spécialités et vos clients associés dans Profils et clients. Ouvrez Maîtrise de polyvalence pour voir vos niveaux évalués.',
  },
  clients: {
    purpose: 'Tenir à jour le répertoire des clients, leur statut et leur Prime responsable.',
    how: 'Repérez le client dans le tableau. Utilisez le crayon pour modifier sa fiche ou Ajouter un client pour en créer une.',
  },
  ownClients: {
    purpose: 'Retrouver les clients rattachés à votre portefeuille.',
    how: 'Repérez le client dans le tableau, puis lisez son secteur et son statut. Pour travailler sur ses prochaines actions, ouvrez Suivis.',
  },
  toolkit: {
    purpose: 'Accéder aux outils de procédures par client et de prise en charge TI.',
    how: 'Ouvrez l’outil Installation de postes TI ou Prise en charge client TI. Pour reprendre un dossier, consultez aussi l’activité récente ou les dossiers en cours.',
  },
  suivis: {
    purpose: 'Planifier les prochaines actions par client tout en conservant la trace des anciens suivis.',
    how: 'Ouvrez un client depuis la vue d’ensemble, puis ouvrez la rubrique voulue et enregistrez-la. Pour un ancien suivi, ajoutez un complément sans modifier l’original.',
  },
  raci: {
    purpose: 'Clarifier qui réalise, approuve, est consulté ou informé pour chaque tâche type, sans attribuer de droits dans l’application.',
    how: 'Repérez une tâche, puis lisez ses colonnes à l’aide de la légende RACI. Sur mobile, faites défiler le tableau horizontalement pour voir les autres rôles.',
  },
  administration: {
    purpose: 'Gérer les comptes App Prime, leur rôle, leur activation et leur double authentification.',
    how: 'Utilisez Nouvel usager pour créer un compte, ou repérez un compte existant dans la liste pour gérer son accès ou son association à un Prime.',
  },
  onboardingRegister: {
    purpose: 'Documenter la prise en charge TI d’un client et garder une trace des vérifications et des suites à donner.',
    how: 'Ouvrez un dossier du registre ou choisissez Nouvelle. Sélectionnez le client et le technicien, puis remplissez les sections de la checklist et sauvegardez.',
  },
  onboardingInstructions: {
    purpose: 'Préparer la démarche de prise en charge avant de remplir un dossier.',
    how: 'Parcourez les trois étapes ci-dessous, puis revenez au Registre pour ouvrir ou commencer un dossier.',
  },
  skillsMatrix: {
    purpose: 'Lire les niveaux évalués par compétence. Un niveau « À évaluer » signifie que le niveau est inconnu.',
    how: 'Filtrez la matrice par Prime, compétence ou niveau, puis croisez la ligne du Prime et la colonne de la compétence.',
  },
  skillsTeam: {
    purpose: 'Repérer les compétences couvertes dans l’équipe et celles pour lesquelles une seule personne a atteint le niveau Autonome ou Référent.',
    how: 'Lisez la couverture par compétence, puis consultez les forces et pistes de formation de chaque Prime.',
  },
  skillsSelf: {
    purpose: 'Distinguer vos forces, vos pistes de formation et vos compétences encore à évaluer.',
    how: 'Consultez la couverture de votre profil, puis la liste de vos forces évaluées et des sujets à travailler.',
  },
  skillsMatch: {
    purpose: 'Comparer les compétences évaluées aux exigences d’un mandat, sans attribution automatique.',
    how: 'Choisissez les compétences requises et leur niveau minimal, puis lisez les écarts et la disponibilité affichée pour chaque Prime.',
  },
  skillsManage: {
    purpose: 'Tenir à jour le catalogue commun sans effacer les évaluations des compétences archivées.',
    how: 'Ajoutez une compétence ou ouvrez Modifier sur une entrée existante, puis enregistrez sa modification.',
  },
} as const;
