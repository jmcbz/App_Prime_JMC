/** Génère un audit local en lecture seule compatible Windows PowerShell 5.1. */
export type WorkstationAuditOptions = {
  clientName: string;
  computerPrefix: string;
  adminLocal: string;
  keyboards: string[];
  printerName: string;
  apps: string[];
  /** Opt-in: pass the opened dossier snapshot, otherwise the selected client's template. */
  procedure?: { name: string; sections: AuditProcedureSection[]; source?: string };
};

export type AuditProcedureStep = { id: string; title: string; note: string; etat?: 'todo' | 'fait' | 'na'; commentaire?: string };
export type AuditProcedureSection = { title: string; steps: AuditProcedureStep[] };

export const DEFAULT_WORKSTATION_AUDIT_OPTIONS: WorkstationAuditOptions = {
  clientName: 'BZ', computerPrefix: 'PC-', adminLocal: 'bzinc',
  keyboards: ['fr-CA'], printerName: '',
  apps: ['Microsoft 365 / Office', 'Adobe Acrobat', 'Google Chrome', 'TeamViewer', 'Lenovo Vantage'],
};

function psLiteral(value: string): string {
  return "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote) + "'";
}
function psArray(values: string[]): string {
  return values.map(psLiteral).join(', ');
}

const APP_PROBES = String.raw`
function Read-AppInventory {
    if ($script:AppInventory) { return $script:AppInventory }
    $names = @()
    $packages = @()
    $readable = $true
    $keys = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
              'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
              'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
    # The launcher uses the native host. A 32-bit host on 64-bit Windows cannot rule out missing entries.
    if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) { $readable = $false }
    foreach ($key in $keys) {
        try {
            foreach ($entry in @(Get-ChildItem $key -ErrorAction Stop)) {
                try {
                    # PSPath vient du fournisseur : ne pas interpréter les crochets comme des jokers.
                    $properties = Get-ItemProperty -LiteralPath $entry.PSPath -ErrorAction Stop
                    if ($null -eq $properties) { $readable = $false }
                    else { $names += @($properties) }
                } catch { $readable = $false }
            }
        } catch { if ($_.Exception -isnot [System.Management.Automation.ItemNotFoundException]) { $readable = $false } }
    }
    try { $packages = @(Get-AppxPackage -ErrorAction Stop) } catch { $readable = $false }
    $script:AppInventory = @{ Names = $names; Packages = $packages; Readable = $readable }
    return $script:AppInventory
}

function Test-AppEvidence([string]$label,[string[]]$names,[string[]]$packages,[string]$missing = 'ECHEC',[string]$namePattern = '') {
    try {
        $inventory = Read-AppInventory
        $hit = $inventory.Names | Where-Object {
            $name = ([string]$_.DisplayName).Trim()
            $name -and ($names -contains $name -or ($namePattern -and $name -match $namePattern))
        } | Select-Object -First 1
        $hitAppx = $inventory.Packages | Where-Object { $_.Name -and $packages -contains ([string]$_.Name).Trim() } | Select-Object -First 1
        if ($hit) { Add-Check 'Applications' $label 'OK' ("{0} {1} (entrée d’inventaire)" -f $hit.DisplayName, $hit.DisplayVersion) }
        elseif ($hitAppx) { Add-Check 'Applications' $label 'OK' ("Application Store : {0} {1} (session courante)" -f $hitAppx.Name, $hitAppx.Version) }
        elseif (-not $inventory.Readable) { Add-Check 'Applications' $label 'A VERIFIER' 'Inventaire applicatif indisponible ou incomplet' }
        elseif ($label -eq 'Lenovo Vantage' -and (Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).Manufacturer -notmatch 'Lenovo') {
            Add-Check 'Applications' $label 'A VERIFIER' 'Optionnelle selon le fabricant'
        } else {
            Add-Check 'Applications' $label $missing 'Non détectée dans le registre de désinstallation ni dans les applications Store de la session courante'
        }
    } catch { Add-Check 'Applications' $label 'A VERIFIER' 'Vérification applicative incomplète' }
}
`;

const SCRIPT_TEMPLATE = String.raw`<#
.SYNOPSIS
    Audit de montage de poste — audit client
.DESCRIPTION
    Vérifie automatiquement les points techniques de la procédure de montage de poste
    et produit un rapport HTML (+ résumé console). À lancer À LA FIN du montage,
    dans la session de l'USAGER (certains contrôles sont par profil : clavier, apps par défaut).
.UTILISATION
    PowerShell (idéalement en admin) : remplacer le chemin ci-dessous par le fichier téléchargé.
    Son nom dépend du client et de la procédure ; ne pas le renommer pour suivre cet exemple.
      powershell.exe -ExecutionPolicy Bypass -File "<chemin exact du fichier téléchargé>" -Pause
    Un chemin relatif part du dossier courant de PowerShell, pas automatiquement de Téléchargements.
    Utiliser un chemin absolu entre guillemets (espaces, accents et OneDrive acceptés).
    Rapport sur le Bureau : AuditPoste_<NOMPC>_<date>.html ; chemin complet affiché en console.
    Après écriture, ouverture automatique du HTML dans l'application associée, avant la pause.
    Une demande acceptée par Windows ne confirme pas l'affichage ; un échec affiche son diagnostic.
    -NoPause ne désactive pas cette ouverture ; son échec conserve le rapport et le code d'audit.
    Si le chemin du Bureau est vide : repli dans le dossier du script, existant et accessible en écriture.
    Pour choisir un autre dossier existant : -ReportDir "<dossier de rapport>" (aucun dossier créé).
    La fenêtre attend Entrée par défaut avant la sortie, même en cas d'erreur d'exécution.
    -Pause reste accepté (compatibilité) ; -NoPause désactive toute saisie pour l'automatisation.
    Si les deux options sont données, -NoPause a priorité.
    Pour conserver aussi les erreurs de démarrage ou de syntaxe : utiliser le lanceur CMD voisin.
    Ces erreurs surviennent avant l'exécution du PS1 et ne peuvent pas être interceptées ici.
    Codes : 0 = conforme ; 1 = audit non validé, rapport produit ; 2 = erreur technique.
    Le code 1 ne valide pas les étapes manuelles et ne signifie pas forcément un plantage.
.NOTES
    Compatible Windows PowerShell 5.1 et PowerShell 7. v1 — BZ.
#>
param(
    [string]$ReportDir = [Environment]::GetFolderPath('Desktop'),
    [switch]$Pause,
    [switch]$NoPause
)

# -Pause reste accepté pour les anciens raccourcis ; -NoPause a priorité.
function Wait-AuditClose {
    if (-not $NoPause) {
        try { [void](Read-Host 'Appuyez sur Entrée pour fermer') }
        catch { Write-Warning 'Pause indisponible dans cette session' -WarningAction Continue }
    }
}

# Intercepte les erreurs d'exécution hors des contrôles locaux, dès l'initialisation.
# Ne pas afficher PositionMessage / les variables : ils contiennent le code et les données client.
trap {
    Write-Host ('Erreur inattendue : {0}' -f $_.Exception.Message) -ForegroundColor Red
    Write-Host ('Emplacement : {0} ; ligne {1}, colonne {2}' -f $_.InvocationInfo.ScriptName, $_.InvocationInfo.ScriptLineNumber, $_.InvocationInfo.OffsetInLine) -ForegroundColor Red
    if ($_.ScriptStackTrace) { Write-Host ('Pile PowerShell : {0}' -f $_.ScriptStackTrace) -ForegroundColor Red }
    Write-Host 'Audit interrompu (code 2) : conserver ce message pour le diagnostic.' -ForegroundColor Yellow
    Wait-AuditClose
    exit 2
}
$ErrorActionPreference = 'Stop'

# Configuration client : valeurs de données littérales, jamais évaluées comme code.
$Config = @{
    ClientName = __CLIENT__
    ComputerPrefix = __PREFIX__
    AdminLocal = __ADMIN__
    Keyboards = @(__KEYBOARDS__)
    PrinterName = __PRINTER__
    Apps = @(__APPS__)
}

$script:Resultats = New-Object System.Collections.ArrayList

function Add-Check {
    param([string]$Categorie,[string]$Nom,[string]$Etat,[string]$Detail)
    $row = [pscustomobject]@{ Categorie = $Categorie; Nom = $Nom; Etat = $Etat; Detail = $Detail }
    if ($null -ne $script:StepEvidence) {
        [void]$script:StepEvidence.Add($row)
        return
    }
    [void]$script:Resultats.Add($row)
    $c = switch ($Etat) { 'OK' {'Green'} 'ECHEC' {'Red'} default {'Yellow'} }
    Write-Host ("[{0,-9}] {1} — {2}" -f $Etat, $Nom, $Detail) -ForegroundColor $c
}

Write-Host ""
Write-Host "=== AUDIT DE MONTAGE DE POSTE — audit client ===" -ForegroundColor Cyan
Write-Host ("Poste : {0} · Usager : {1} · {2}" -f $env:COMPUTERNAME, $env:USERNAME, (Get-Date -Format 'yyyy-MM-dd HH:mm')) -ForegroundColor Cyan
Write-Host ""

# --- 1. Système d'exploitation -------------------------------------------
try {
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
    $edition = [string]$cv.EditionID
    $version = if ($cv.DisplayVersion) { $cv.DisplayVersion } else { $cv.ReleaseId }
    $build = 0
    if ($edition -notmatch '\A[A-Za-z][A-Za-z0-9]*\z' -or $cv.InstallationType -notin @('Client','Server','Server Core','Nano Server') -or
        -not [int]::TryParse([string]$cv.CurrentBuildNumber, [ref]$build) -or $build -le 0) { throw 'Édition, type ou build Windows non lisible' }
    $estWin11 = $build -ge 22000
    $estPro = $edition -in @('Professional', 'ProfessionalN')
    $libelle = "{0}{1} {2} (build {3})" -f ($(if($estWin11 -and $cv.InstallationType -eq 'Client'){'Windows 11 '}else{'Windows '})), $edition, $version, $build
    if ($cv.InstallationType -ne 'Client') { Add-Check 'Système' 'Windows 11 Pro' 'ECHEC' "$libelle — installation non cliente" }
    elseif ($estWin11 -and $estPro) { Add-Check 'Système' 'Windows 11 Pro' 'OK' $libelle }
    elseif ($estPro)            { Add-Check 'Système' 'Windows 11 Pro' 'ECHEC' "$libelle — pas Windows 11" }
    else                        { Add-Check 'Système' 'Windows 11 Pro' 'ECHEC' "$libelle — édition non Pro" }
} catch { Add-Check 'Système' 'Windows 11 Pro' 'A VERIFIER' "Lecture impossible : $($_.Exception.Message)" }

# --- 2. Nom du poste -------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($Config.ComputerPrefix)) {
    Add-Check 'Système' 'Nom du poste conforme' 'A VERIFIER' 'Préfixe du client non défini : valider le nom du poste manuellement'
} elseif ([string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) {
    Add-Check 'Système' 'Nom du poste conforme' 'A VERIFIER' 'Nom du poste non lisible'
} elseif ($script:StandardHostMask -and $Config.ComputerPrefix -eq 'PC-') {
    $etat = if ($env:COMPUTERNAME -match '\APC-[0-9]{5}\z') { 'OK' } else { 'ECHEC' }
    Add-Check 'Système' 'Nom du poste conforme' $etat "$env:COMPUTERNAME (format attendu : PC- suivi de cinq chiffres)"
} elseif ($env:COMPUTERNAME -match ('^' + [regex]::Escape($Config.ComputerPrefix))) {
    Add-Check 'Système' 'Nom du poste conforme' 'OK' "Préfixe configuré respecté : $env:COMPUTERNAME"
} else {
    Add-Check 'Système' 'Nom du poste conforme' 'ECHEC' ("{0} ne respecte pas le motif « {1} »" -f $env:COMPUTERNAME, $Config.ComputerPrefix)
}

# --- 3. Jonction Entra ID / Autopilot -------------------------------------
try {
    if (-not (Get-Command dsregcmd -ErrorAction SilentlyContinue)) { throw 'dsregcmd indisponible' }
    $dsreg = (& dsregcmd /status 2>$null | Out-String)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($dsreg)) { throw 'dsregcmd sans résultat fiable' }
    $joinLines = [regex]::Matches($dsreg, '(?m)^[ \t]*AzureAdJoined[ \t]*:[ \t]*([^\r\n]*)\r?$')
    if ($joinLines.Count -ne 1) { throw 'État de jonction absent ou ambigu' }
    $joinState = $joinLines[0].Groups[1].Value.Trim()
    if ($joinState -ceq 'YES') { Add-Check 'Identité' 'Joint à Entra ID (Azure AD)' 'OK' 'AzureAdJoined : YES' }
    elseif ($joinState -ceq 'NO') { Add-Check 'Identité' 'Joint à Entra ID (Azure AD)' 'ECHEC' 'AzureAdJoined : NO' }
    else { throw 'État de jonction inconnu' }
} catch { Add-Check 'Identité' 'Joint à Entra ID (Azure AD)' 'A VERIFIER' 'dsregcmd indisponible ou résultat illisible' }

# --- 4. Inscription Intune (MDM) -------------------------------------------
try {
    $enrollments = @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Enrollments' -ErrorAction Stop)
    $mdm = $false
    foreach ($enrollment in $enrollments) {
        $p = Get-ItemProperty -LiteralPath $enrollment.PSPath -ErrorAction Stop
        if ($null -eq $p) { throw 'Lecture vide pour une clé énumérée' }
        if ($p.ProviderID -eq 'MS DM Server') { $mdm = $true }
    }
    if ($mdm) { Add-Check 'Identité' 'Inscrit dans Intune (MDM)' 'OK' 'Inscription « MS DM Server » présente' }
    else { Add-Check 'Identité' 'Inscrit dans Intune (MDM)' 'ECHEC' 'Aucune inscription MDM trouvée' }
} catch { Add-Check 'Identité' 'Inscrit dans Intune (MDM)' 'A VERIFIER' 'Lecture des inscriptions impossible' }

# --- 5. Compte admin local -------------------------------------------------
$adminLabel = "Compte local « $($Config.AdminLocal) »"
try {
    # -Name accepte les jokers; comparer les noms littéralement plutôt que lui passer la configuration.
    $users = @(Get-LocalUser -ErrorAction Stop)
    if (@($users | Where-Object { [string]::IsNullOrWhiteSpace($_.Name) }).Count) { throw 'Inventaire local incomplet' }
    $matchingUsers = @($users | Where-Object { $_.Name -eq $Config.AdminLocal })
    if ($matchingUsers.Count -eq 0) { Add-Check 'Identité' $adminLabel 'ECHEC' 'Compte absent de la liste des comptes locaux' }
    elseif ($matchingUsers.Count -ne 1 -or $matchingUsers[0].Enabled -isnot [bool] -or -not $matchingUsers[0].SID) { throw 'Compte local illisible' }
    elseif (-not $matchingUsers[0].Enabled) { Add-Check 'Identité' $adminLabel 'ECHEC' 'Compte désactivé' }
    else {
        $grp = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop)
        if (@($grp | Where-Object { $_.SID -eq $matchingUsers[0].SID }).Count) { Add-Check 'Identité' $adminLabel 'OK' 'Présent, actif, membre direct du groupe Administrateurs' }
        elseif (@($grp | Where-Object { -not $_.SID }).Count) { throw 'Membres du groupe illisibles' }
        else { Add-Check 'Identité' $adminLabel 'ECHEC' 'Compte non membre direct du groupe Administrateurs' }
    }
} catch { Add-Check 'Identité' $adminLabel 'A VERIFIER' 'Inventaire des comptes ou du groupe Administrateurs illisible (droits ou module indisponible)' }

# --- 6. Windows Update ------------------------------------------------------
try {
    Write-Host "  (recherche de mises à jour en attente — peut prendre 1 à 2 minutes...)" -ForegroundColor DarkGray
    $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
    $searcher.CanAutomaticallyUpgradeService = $false # Option de recherche WUA, pas une stratégie système.
    $search = $searcher.Search("IsInstalled=0 and Type='Software' and IsHidden=0")
    if ($search.ResultCode -ne 2) { throw 'Recherche Windows Update non aboutie (résultat possiblement incomplet)' }
    $pend = $search.Updates
    if ($null -eq $pend -or $null -eq $pend.PSObject.Properties['Count']) { throw 'Inventaire Windows Update absent' }
    $pendingCount = $pend.Count
    if ($null -eq $pendingCount -or $pendingCount -isnot [int] -or $pendingCount -lt 0) { throw 'Nombre de mises à jour illisible' }
    if ($pendingCount -gt 0) {
        $noms = ($pend | Select-Object -First 3 | ForEach-Object { $_.Title }) -join ' ; '
        Add-Check 'Mises à jour' 'Windows Update à jour' 'ECHEC' ("{0} en attente : {1}..." -f $pendingCount, $noms)
    } else {
        $reboot = (New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired
        if ($reboot -isnot [bool]) { throw 'Indicateur de redémarrage illisible' }
        if ($reboot) { Add-Check 'Mises à jour' 'Windows Update à jour' 'ECHEC' 'Redémarrage requis pour terminer des mises à jour' }
        else { Add-Check 'Mises à jour' 'Windows Update à jour' 'OK' 'Aucune mise à jour logicielle non masquée en attente selon la source Windows Update configurée; aucun redémarrage demandé par WUA' }
    }
} catch { Add-Check 'Mises à jour' 'Windows Update à jour' 'A VERIFIER' 'Recherche Windows Update ou état de redémarrage indisponible ou incomplet' }

# --- 7. Applications requises ----------------------------------------------
${APP_PROBES}
$seenApps = @{} # Hashtable keys compare case-insensitively in Windows PowerShell 5.1 and PS 7.
foreach ($configuredApp in $Config.Apps) {
    $app = [regex]::Replace(([string]$configuredApp).Trim(), '\s+', ' ')
    if (-not $app -or $seenApps.ContainsKey($app)) { continue }
    $seenApps[$app] = $true
    if ($script:CoveredApps -contains $app) { continue }
    # Noms complets approuvés uniquement : les composants auxiliaires ne prouvent pas l'installation.
    $aliases = switch ($app) {
        'Microsoft 365 / Office' { @('Microsoft 365 Apps for enterprise', 'Microsoft 365 Apps for business', 'Microsoft Office Professional Plus 2019', 'Microsoft Office Professional Plus 2021', 'Microsoft Office LTSC Professional Plus 2021', 'Microsoft Office Standard 2019', 'Microsoft Office Standard 2021', 'Microsoft Office LTSC Standard 2021', 'Microsoft Office Home and Business 2019', 'Microsoft Office Home and Business 2021', 'Microsoft Office Home and Student 2019', 'Microsoft Office Home and Student 2021') }
        'Adobe Acrobat' { @('Adobe Acrobat', 'Adobe Acrobat (64-bit)') } # Not paid Acrobat entitlement.
        default { @($app) }
    }
    if ($app -eq 'Microsoft 365 / Office') {
        $aliases = @($aliases | ForEach-Object { $_; "$_ - fr-ca"; "$_ - en-us"; "$_ - fr-fr" })
    }
    $appxAliases = if ($app -eq 'Lenovo Vantage') { @('E046963F.LenovoCompanion', 'E0469640.LenovoVantage') } else { @($app) }
    Test-AppEvidence $app $aliases $appxAliases
}

# --- 8. Clavier : langues ----------------------------------------------------
$canadianFrench = $Config.Keyboards.Count -eq 1 -and $Config.Keyboards[0] -eq 'fr-CA'
$keyboardLabel = if ($canadianFrench) { 'Clavier FR-CA uniquement' } else { 'Langues et clavier configurés' }
try {
    $langs = @(Get-WinUserLanguageList -ErrorAction Stop)
    $tags = @($langs | ForEach-Object { $_.LanguageTag })
    $inattendues = @($tags | Where-Object { $Config.Keyboards -notcontains $_ })
    $manquantes = @($Config.Keyboards | Where-Object { $tags -notcontains $_ })
    if ($tags.Count -eq 0 -or @($tags | Where-Object { -not $_ }).Count) { Add-Check 'Configuration' $keyboardLabel 'A VERIFIER' 'Liste des langues vide ou incomplète' }
    elseif ($inattendues.Count -gt 0 -or $manquantes.Count -gt 0) {
        Add-Check 'Configuration' $keyboardLabel 'ECHEC' ("Langues inattendues : {0} ; manquantes : {1}" -f ($inattendues -join ', '), ($manquantes -join ', '))
    } else {
        $tips = @($langs | ForEach-Object { $_.InputMethodTips })
        if ($tips.Count -eq 0 -or @($tips | Where-Object { -not $_ }).Count) { Add-Check 'Configuration' $keyboardLabel 'A VERIFIER' 'Méthodes de saisie non lisibles' }
        elseif ($canadianFrench -and @($tips | Where-Object { $_ -ne '0C0C:00001009' }).Count -eq 0) {
            # Profil français (Canada), disposition Français (Canada) ; exclut notamment le clavier US.
            Add-Check 'Configuration' $keyboardLabel 'OK' ("Langue : fr-CA ; clavier : {0}" -f ($tips -join ', '))
        } elseif ($canadianFrench) {
            Add-Check 'Configuration' $keyboardLabel 'ECHEC' ("Claviers inattendus : {0} (attendu : 0C0C:00001009)" -f ($tips -join ', '))
        } else { Add-Check 'Configuration' $keyboardLabel 'A VERIFIER' ("Langues configurées présentes : {0}. Disposition de clavier attendue non définie : vérifier manuellement" -f ($tags -join ', ')) }
    }
} catch { Add-Check 'Configuration' $keyboardLabel 'A VERIFIER' 'Lecture impossible (lancer dans la session usager)' }

# --- 9. Applications par défaut ---------------------------------------------
try {
    $pdfProg = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.pdf\UserChoice' -ErrorAction Stop).ProgId
    if ($pdfProg -match '^(?:AcroExch|Acrobat)\.Document\.(?:DC|2015|2017|2020)$') { Add-Check 'Configuration' 'PDF par défaut = Adobe' 'OK' $pdfProg }
    elseif ($pdfProg) { Add-Check 'Configuration' 'PDF par défaut = Adobe' 'ECHEC' ("Actuel : {0}" -f $pdfProg) }
    else { Add-Check 'Configuration' 'PDF par défaut = Adobe' 'A VERIFIER' 'Association non définie' }
} catch { Add-Check 'Configuration' 'PDF par défaut = Adobe' 'A VERIFIER' 'Association non lisible' }
try {
    $httpProg = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction Stop).ProgId
    $httpsProg = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -ErrorAction Stop).ProgId
    if (-not $httpProg -or -not $httpsProg) { Add-Check 'Configuration' 'Navigateur par défaut = Chrome' 'A VERIFIER' 'Association HTTP ou HTTPS non définie' }
    elseif ($httpProg -eq 'ChromeHTML' -and $httpsProg -eq 'ChromeHTML') { Add-Check 'Configuration' 'Navigateur par défaut = Chrome' 'OK' ("HTTP : {0} ; HTTPS : {1}" -f $httpProg, $httpsProg) }
    else { Add-Check 'Configuration' 'Navigateur par défaut = Chrome' 'ECHEC' ("HTTP : {0} ; HTTPS : {1}" -f $httpProg, $httpsProg) }
} catch { Add-Check 'Configuration' 'Navigateur par défaut = Chrome' 'A VERIFIER' 'Association HTTP ou HTTPS non lisible' }

# --- 10. Imprimante ----------------------------------------------------------
try {
    $printers = @(Get-Printer -ErrorAction Stop)
    $virtual = '\A(?:Microsoft Print to PDF|Microsoft XPS Document Writer|Fax|OneNote(?: \(Desktop\)| for Windows 10)?|OneDrive)\z'
    $imp = @($printers | Where-Object { $_.Name -and $_.Name -notmatch $virtual })
    if ($Config.PrinterName) { $imp = @($imp | Where-Object { $_.Name -match [regex]::Escape($Config.PrinterName) }) }
    if ($Config.PrinterName -and $imp.Count -gt 1) {
        Add-Check 'Configuration' 'Imprimante installée' 'A VERIFIER' ("Plusieurs files correspondent au motif « {0} » ({1}); confirmer la file du client" -f $Config.PrinterName, $imp.Count)
    } elseif ($imp.Count) {
        Add-Check 'Configuration' 'Imprimante installée' 'OK' ('File présente (fonctionnement non testé) : ' + (($imp | ForEach-Object { $_.Name }) -join ' ; '))
    } elseif (@($printers | Where-Object { -not $_.Name }).Count) { throw 'Liste des files incomplète' }
    elseif ($Config.PrinterName) { Add-Check 'Configuration' 'Imprimante installée' 'ECHEC' "Aucune file correspondant au motif littéral « $($Config.PrinterName) »" }
    else { Add-Check 'Configuration' 'Imprimante installée' 'ECHEC' 'Aucune file d''imprimante non virtuelle détectée' }
} catch { Add-Check 'Configuration' 'Imprimante installée' 'A VERIFIER' 'Lecture impossible' }

# --- 11. Langue d'Office -------------------------------------------------------
$lr = Get-ItemProperty 'HKCU:\Software\Microsoft\Office\16.0\Common\LanguageResources' -ErrorAction SilentlyContinue
if ($lr -and ($lr.UILanguage -in 3084, 1036)) { Add-Check 'Configuration' 'Office en français' 'OK' ("UILanguage = {0}" -f $lr.UILanguage) }
elseif ($lr -and $lr.UILanguage) { Add-Check 'Configuration' 'Office en français' 'ECHEC' ("UILanguage = {0} (3084/1036 attendu)" -f $lr.UILanguage) }
else { Add-Check 'Configuration' 'Office en français' 'A VERIFIER' 'Office pas encore ouvert dans cette session (clé absente)' }

# --- 12. BitLocker -------------------------------------------------------------
try {
    $bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop
    if ($bl.ProtectionStatus -eq 'On') { Add-Check 'Sécurité' 'BitLocker actif (C:)' 'OK' ("Chiffré à {0} %" -f $bl.EncryptionPercentage) }
    else { Add-Check 'Sécurité' 'BitLocker actif (C:)' 'ECHEC' ("ProtectionStatus : {0}" -f $bl.ProtectionStatus) }
} catch { Add-Check 'Sécurité' 'BitLocker actif (C:)' 'A VERIFIER' 'Lecture impossible (droits admin requis)' }

# --- Points manuels (non vérifiables par script) --------------------------------
$Manuels = @(
    'Signature courriel conforme (pas de virgule sans titre)',
    'MFA fonctionnel : Microsoft Authenticator (+ DUO si accès TS)',
    'Police par défaut Arial 10 dans Word, Excel, PowerPoint et Outlook',
    'Boîte Outlook entièrement en français (vérification visuelle)',
    'Icônes Office et Chrome épinglées à la barre des tâches',
    'Raccourcis web du client présents (Chrome/Edge)',
    'Accès TS : apps publiées sur le bureau + Log Off (icône rouge OFF)',
    'Code d''ouverture de l''ordinateur défini (6 chiffres du billet BZ)',
    'Teams : groupes du client accessibles',
    'Test final : session usager complète et fonctionnelle'
)

# ============================ RAPPORT ============================
$ok     = @($Resultats | Where-Object { $_.Etat -eq 'OK' }).Count
$echec  = @($Resultats | Where-Object { $_.Etat -eq 'ECHEC' }).Count
$verif  = @($Resultats | Where-Object { $_.Etat -eq 'A VERIFIER' }).Count
$manuel = @($Resultats | Where-Object { $_.Etat -eq 'MANUEL' }).Count + $Manuels.Count

Write-Host ""
Write-Host ("RÉSULTAT : {0} OK · {1} ÉCHEC · {2} À VÉRIFIER (+{3} points manuels)" -f $ok, $echec, $verif, $manuel) -ForegroundColor 'Yellow'

$badge = @{ 'OK' = '#16763D|#e6f2ea|&#10004; OK'; 'ECHEC' = '#B4234A|#fbe9ee|&#10008; ÉCHEC'; 'A VERIFIER' = '#B45309|#fdf3e3|&#9888; À VÉRIFIER'; 'MANUEL' = '#445575|#e9eef8|&#9744; MANUEL' }
function HtmlEnc([string]$s) {
    return [System.Net.WebUtility]::HtmlEncode($s)
}
$lignes = ''
$catPrec = ''
foreach ($r in $Resultats) {
    if ($r.Categorie -ne $catPrec) {
        $lignes += "<tr class='sec'><td colspan='3'>$(HtmlEnc $r.Categorie)</td></tr>"
        $catPrec = $r.Categorie
    }
    $b = $badge[$r.Etat].Split('|')
    $lignes += "<tr><td>$(HtmlEnc $r.Nom)</td><td style='text-align:center'><span class='bdg' style='color:$($b[0]);background:$($b[1])'>$($b[2])</span></td><td class='det'>$(HtmlEnc $r.Detail)</td></tr>"
}
$manuelLis = ($Manuels | ForEach-Object { "<li>&#9744; $(HtmlEnc $_)</li>" }) -join ''
$dt = Get-Date -Format 'yyyy-MM-dd HH:mm'
$complete = $echec -eq 0 -and $verif -eq 0 -and $manuel -eq 0
$couleurGlobal = if ($complete) { '#16763D' } else { '#B45309' }
$verdict = if ($complete) { 'CONFORME' } elseif ($echec -gt 0) { "NON CONFORME — $echec échec(s), $verif à vérifier et $manuel points manuels non validés" } else { "NON VALIDÉ — $verif à vérifier et $manuel points manuels non validés" }

$html = @"
<!doctype html><html lang='fr-CA'><head><meta charset='utf-8'><title>Audit poste $(HtmlEnc $env:COMPUTERNAME)</title><style>
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:'Segoe UI',system-ui,sans-serif;margin:0;background:#eef1f6;color:#1b2330;font-size:14px}
.wrap{max-width:900px;margin:0 auto;padding:18px}
.band{background:linear-gradient(130deg,#0F1D38,#1b3566 60%,#235089);color:#fff;border-radius:10px;padding:16px 20px;display:flex;align-items:center;gap:14px}
.logo{width:40px;height:40px;border-radius:10px;background:linear-gradient(135deg,#1C6EB4,#3b8ad4);display:flex;align-items:center;justify-content:center;font-weight:700}
.band h1{margin:0;font-size:1.15rem}.band .k{font-size:.66rem;letter-spacing:2.5px;text-transform:uppercase;color:#aac4e4}
.band .r{margin-left:auto;text-align:right;font-size:.74rem;color:#cdddf0;line-height:1.5}
.kpis{display:flex;gap:10px;margin:12px 0}
.kpi{flex:1;background:#fff;border:1px solid #e2e7ee;border-radius:9px;padding:10px 12px;border-top:3px solid #1C6EB4}
.kpi b{font-size:1.3rem}.kpi span{display:block;font-size:.65rem;color:#6b7686;text-transform:uppercase;letter-spacing:.5px}
.verdict{background:#fff;border:2px solid $couleurGlobal;color:$couleurGlobal;border-radius:9px;padding:10px 14px;font-weight:700;margin-bottom:12px}
table{width:100%;border-collapse:collapse;background:#fff;font-size:.84rem}
th{background:#0F1D38;color:#fff;padding:7px 10px;text-align:left;font-size:.7rem;text-transform:uppercase;letter-spacing:.6px}
td{border:1px solid #d7dee8;padding:6px 10px;vertical-align:top}
tr.sec td{background:#e2eaf4;font-weight:700;color:#0F1D38;border-left:3px solid #1C6EB4}
.bdg{display:inline-block;padding:1px 10px;border-radius:99px;font-size:.7rem;font-weight:700;white-space:nowrap}
.det{color:#49536a;font-size:.78rem}
h2{color:#0F1D38;font-size:1rem;margin:18px 0 8px}
ul{background:#fff;border:1px solid #e2e7ee;border-radius:9px;margin:0;padding:12px 12px 12px 30px}
li{margin:4px 0}
.foot{text-align:center;color:#9aa4b2;font-size:.68rem;margin-top:14px}
.sig{margin-top:22px;display:flex;gap:40px;font-size:.8rem;color:#444}
.sig div{flex:1;border-top:1.5px solid #333;padding-top:5px}
@media print{body{background:#fff}.wrap{padding:0}}
</style></head><body><div class='wrap'>
<div class='band'><div class='logo'>BZ</div>
<div><div class='k'>Audit de montage de poste</div><h1>$(HtmlEnc $env:COMPUTERNAME)</h1></div>
<div class='r'>Client : $(HtmlEnc $Config.ClientName)<br>Usager : $(HtmlEnc $env:USERNAME)<br>$(HtmlEnc $dt)</div></div>
<div class='kpis'>
<div class='kpi' style='border-top-color:#16763D'><b style='color:#16763D'>$ok</b><span>Conformes</span></div>
<div class='kpi' style='border-top-color:#B4234A'><b style='color:#B4234A'>$echec</b><span>Échecs</span></div>
<div class='kpi' style='border-top-color:#B45309'><b style='color:#B45309'>$verif</b><span>À vérifier</span></div>
<div class='kpi'><b>$manuel</b><span>Points manuels</span></div>
</div>
<div class='verdict'>$verdict</div>
<table><tr><th>Contrôle</th><th style='width:110px'>État</th><th style='width:44%'>Détail</th></tr>$lignes</table>
<h2>Points à valider manuellement</h2><ul>$manuelLis</ul>
<div class='sig'><div>Signature du technicien</div><div>Date</div></div>
<div class='foot'>Audit de montage de poste — BZ v1 · généré automatiquement · $(HtmlEnc $dt)</div>
</div></body></html>
"@

try {
    if (-not $PSBoundParameters.ContainsKey('ReportDir') -and [string]::IsNullOrWhiteSpace($ReportDir)) {
        $ReportDir = $PSScriptRoot
        Write-Host ("Bureau indisponible : rapport dans le dossier du script : {0}" -f $ReportDir) -ForegroundColor Yellow
    }
    if ([string]::IsNullOrWhiteSpace($ReportDir)) { throw 'ReportDir vide : préciser un dossier existant avec -ReportDir' }
    if (-not (Test-Path -LiteralPath $ReportDir -PathType Container)) { throw 'Dossier de rapport introuvable' }
    $fichier = Join-Path $ReportDir ("AuditPoste_{0}_{1}.html" -f $env:COMPUTERNAME, (Get-Date -Format 'yyyyMMdd_HHmm'))
    $html | Out-File -LiteralPath $fichier -Encoding utf8 -ErrorAction Stop
} catch {
    Write-Error ('Écriture du rapport impossible : {0}' -f $_.Exception.Message) -ErrorAction Continue
    Wait-AuditClose
    exit 2
}
Write-Host ""
Write-Host "Rapport : $fichier" -ForegroundColor Cyan
if (-not $complete) { Write-Host 'Audit non validé : consulter les échecs et validations restantes dans le rapport (code 1).' -ForegroundColor Yellow }
# Ouverture du fichier associé par le shell Windows, sans commande ni arguments interpolés.
try {
    Start-Process -FilePath $fichier -Verb Open -ErrorAction Stop
    Write-Host 'Ouverture automatique demandée à Windows (affichage non confirmé). Si aucune fenêtre ne paraît, ouvrir le chemin du rapport ci-dessus.' -ForegroundColor Cyan
} catch {
    Write-Warning ('Ouverture automatique du rapport impossible : {0}' -f $_.Exception.Message) -WarningAction Continue
    Write-Host ('Rapport conservé : {0}' -f $fichier) -ForegroundColor Yellow
    Write-Host 'Ouvrir ce fichier HTML manuellement dans une session interactive avec une application associée. Le code de sortie reste celui de l''audit.' -ForegroundColor Yellow
}
Wait-AuditClose
exit $(if ($complete) { 0 } else { 1 })
`;

// An exact ID/title pair identifies an unchanged seeded instruction, not a keyword match.
type StandardProbe = { title: string; block?: number; seedNote?: string; code?: string; manual?: string; coversApps?: string[] };
const STANDARD_PROBES: Record<string, StandardProbe> = {
  'bz-1-1': { title: 'Installer / valider Windows 11 Pro', block: 1 },
  'bz-1-2': { title: 'Renommer le poste (PC-#####)', block: 2, seedNote: 'Standard de nommage du client.' },
  'bz-1-3': {
    title: "Ajouter le poste dans Autopilot avec le compte de l'usager",
    code: String.raw`try {
    $profile = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Provisioning\Diagnostics\Autopilot' -ErrorAction Stop
    $tenant = [guid]::Empty
    if ($profile.IsAutopilotDisabled -eq 1) { Add-Check 'Identité' 'Profil Autopilot local' 'MANUEL' 'Profil non téléchargé ou non actif selon les traces locales' }
    elseif ([guid]::TryParse([string]$profile.CloudAssignedTenantId, [ref]$tenant) -and $tenant -ne [guid]::Empty -and -not [string]::IsNullOrWhiteSpace($profile.CloudAssignedTenantDomain)) {
        Add-Check 'Identité' 'Profil Autopilot local' 'OK' 'Traces locales cohérentes; aucune donnée de locataire affichée ni interrogation du service'
        if ($profile.TenantMatched -eq 0) { Add-Check 'Identité' 'Locataire de la session OOBE' 'A VERIFIER' 'Une divergence est enregistrée dans les traces locales; vérifier le locataire actuel' }
        elseif ($profile.TenantMatched -eq 1) { Add-Check 'Identité' 'Locataire de la session OOBE' 'OK' 'Correspondance enregistrée à l''OOBE; ne confirme pas le compte usager actuel' }
    } else { Add-Check 'Identité' 'Profil Autopilot local' 'MANUEL' 'Pas de preuve locale suffisante; une absence de trace ne prouve pas un échec d''inscription' }
} catch {
    if ($_.Exception -is [System.Management.Automation.ItemNotFoundException]) { Add-Check 'Identité' 'Profil Autopilot local' 'MANUEL' 'Clé de diagnostic locale absente' }
    else { Add-Check 'Identité' 'Profil Autopilot local' 'A VERIFIER' 'Clé de diagnostic locale illisible' }
}`,
    manual: 'Confirmer l’inscription, le locataire attendu et l’affectation au bon usager dans le service Autopilot.',
  },
  'bz-1-4': { title: 'Ajouter le compte admin local bzinc', block: 5 },
  'bz-2-1': { title: 'Mises à jour Windows', block: 6 },
  'bz-2-2': {
    title: 'Mises à jour des pilotes',
    code: `try {
    $devices = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter 'Present = TRUE' -Property Present,ConfigManagerErrorCode -ErrorAction Stop)
    $present = @($devices | Where-Object { $_.Present -eq $true })
    $codes = @($present | ForEach-Object { $_.ConfigManagerErrorCode })
    $faults = @($codes | Where-Object { $_ -in @(2, 10, 18, 28, 31, 32, 37, 38, 39, 40, 48, 52) })
    if ($faults.Count) { Add-Check 'Mises à jour' 'Périphériques présents' 'ECHEC' ("{0} problème(s) de pilote ou de démarrage de périphérique détecté(s); codes Windows : {1}" -f $faults.Count, (($faults | Sort-Object -Unique) -join ', ')) }
    elseif (-not $present.Count -or $devices.Count -ne $present.Count -or $codes.Count -ne $present.Count -or @($codes | Where-Object { $_ -isnot [int] -and $_ -isnot [uint32] }).Count) {
        Add-Check 'Mises à jour' 'Périphériques présents' 'A VERIFIER' 'Inventaire local vide ou incomplet'
    } elseif (@($codes | Where-Object { $_ -ne 0 }).Count) { Add-Check 'Mises à jour' 'Périphériques présents' 'MANUEL' 'Des états non nuls sont signalés (p. ex. périphérique désactivé); confirmer leur pertinence' }
    else { Add-Check 'Mises à jour' 'Périphériques présents' 'OK' ("Aucun problème signalé par le Gestionnaire de périphériques ({0} périphérique(s))" -f $present.Count) }
} catch { Add-Check 'Mises à jour' 'Périphériques présents' 'A VERIFIER' 'Inventaire local des périphériques illisible' }`,
    manual: 'Comparer les versions avec la politique ou le catalogue du fabricant; l’absence d’erreur locale ne prouve pas que les pilotes sont à jour.',
  },
  'bz-2-3': {
    title: 'Installer la suite Office 365',
    code: String.raw`Test-AppEvidence 'Office 365' @() @() 'ECHEC' '\AMicrosoft 365 Apps for (?:enterprise|business)(?: - [a-z]{2,3}-[a-z]{2,4})?\z'`,
    manual: 'Vérifier la licence, le fonctionnement et les paramètres Office demandés (dont les polices).',
  },
  'bz-2-4': {
    title: 'Installer Adobe PDF Pro si requis',
    code: `Test-AppEvidence 'Adobe Acrobat' @('Adobe Acrobat','Adobe Acrobat (64-bit)','Adobe Acrobat Pro','Adobe Acrobat Pro DC') @() 'MANUEL'`,
    manual: 'Confirmer si Adobe Pro est requis, puis vérifier la licence Pro et le fonctionnement. La présence d’Acrobat ne les prouve pas.',
  },
  'bz-2-5': {
    title: 'Installer Chrome + raccourcis web du client',
    code: `Test-AppEvidence 'Google Chrome' @('Google Chrome') @('Google Chrome')`,
    manual: 'Vérifier les raccourcis web du client dans les navigateurs concernés; aucune liste de raccourcis ou de cibles n’est configurée.',
    coversApps: ['Google Chrome'], // Same mandatory name/aliases as the configured app check.
  },
  'bz-2-6': {
    title: 'Installer TeamViewer BZ et le mettre sur le bureau',
    code: `Test-AppEvidence 'TeamViewer BZ (nom exact)' @('TeamViewer BZ') @() 'MANUEL'
if ($script:StepEvidence[0].Etat -ne 'OK') { Test-AppEvidence 'TeamViewer' @('TeamViewer','TeamViewer Host') @() 'MANUEL' }
Test-TeamViewerDesktop`,
    manual: 'La présence d’un TeamViewer générique ne prouve pas la variante BZ. Confirmer le paquet, la visibilité du raccourci et sa cible sans se fier au seul nom.',
  },
  'bz-2-7': { title: "Installer l'imprimante du client", block: 10, seedNote: 'Souvent poussée par Autopilot; valider sur place au besoin.' },
  'bz-2-8': {
    title: 'Applications métier selon la demande',
    manual: 'Vérifier la liste applicable, les licences et le fonctionnement. Les applications configurées sont contrôlées par leur nom, sans déduire les besoins métier de cette étape.',
  },
  'bz-3-1': {
    title: "Configurer Outlook / Teams / OneDrive de l'usager",
    code: `Test-AppEvidence 'Nouvel Outlook' @('Outlook for Windows') @('Microsoft.OutlookForWindows') 'MANUEL'
Test-AppEvidence 'Microsoft Teams' @('Microsoft Teams') @('MSTeams') 'MANUEL'
Test-AppEvidence 'Microsoft OneDrive' @('Microsoft OneDrive') @() 'MANUEL'`,
    manual: 'Vérifier Outlook classique s’il est utilisé, la connexion au bon compte, la synchronisation et le fonctionnement dans la session de l’usager.',
  },
  'bz-3-2': {
    title: 'Mettre les applications par défaut',
    seedNote: 'PDF, courriel, navigateur.',
    code: String.raw`Read-UserChoice 'PDF' 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.pdf\UserChoice'
$urlChoices = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations'
foreach ($protocol in @('http','https','mailto')) {
    Read-UserChoice $protocol.ToUpperInvariant() "$urlChoices\$protocol\UserChoice"
}`,
    manual: 'Comparer les choix du profil avec les applications attendues par le client et tester les ouvertures dans la session de l’usager; une valeur de registre ne garantit pas l’association effective.',
  },
  'bz-3-3': { title: 'Clavier : retirer les autres langues, garder FR/CA', block: 8 },
  'bz-3-4': {
    title: 'Épingler Office et Chrome à la barre des tâches',
    manual: 'Vérifier les épingles visibles dans la session de l’usager; ni l’installation, ni une stratégie, ni un fichier de raccourci ne prouve l’épinglage effectif.',
  },
  'bz-3-5': {
    title: "Configurer l'accès TS et les apps publiées si applicable",
    manual: 'Confirmer si l’accès TS est requis puis vérifier les applications publiées, leur lancement et Log Off. Aucune connexion ni analyse de raccourci distant.',
  },
  'bz-4-1': {
    title: 'Boîte Outlook entièrement en français',
    code: String.raw`try {
    $language = (Get-ItemProperty 'HKCU:\Software\Microsoft\Office\16.0\Common\LanguageResources' -ErrorAction Stop).UILanguage
    if ($language -in @(3084,1036)) { Add-Check 'Configuration' 'Langue Office classique (profil)' 'OK' 'Langue française enregistrée dans Office' }
    elseif ($language -is [int] -and $language -gt 0) { Add-Check 'Configuration' 'Langue Office classique (profil)' 'MANUEL' "Autre langue Office enregistrée (LCID $language); ne prouve pas la langue de la boîte" }
    else { Add-Check 'Configuration' 'Langue Office classique (profil)' 'MANUEL' 'Aucune langue Office explicite lisible dans ce profil' }
} catch {
    if ($_.Exception -is [System.Management.Automation.ItemNotFoundException]) { Add-Check 'Configuration' 'Langue Office classique (profil)' 'MANUEL' 'Aucune trace locale Office dans ce profil' }
    else { Add-Check 'Configuration' 'Langue Office classique (profil)' 'A VERIFIER' 'Paramètre Office illisible' }
}`,
    manual: 'Valider l’interface Outlook et la langue des dossiers de la boîte; la langue Office locale ne les valide pas.',
  },
};

const PROCEDURE_HELPERS = String.raw`
function Get-AuditDesktopLocations {
    [Environment]::GetFolderPath('DesktopDirectory', 'DoNotVerify')
    [Environment]::GetFolderPath('CommonDesktopDirectory', 'DoNotVerify')
}
function Test-AuditLocalFixedDrive([string]$root) {
    return [IO.DriveInfo]::new($root).DriveType -eq [IO.DriveType]::Fixed
}
function Test-TeamViewerDesktop {
    $name = 'Raccourci Bureau'
    $incomplete = $false
    try {
        foreach ($path in @(Get-AuditDesktopLocations)) {
            # Exclure UNC, lecteurs réseau et chemins atypiques avant toute lecture de fichier.
            if ($path -notmatch '\A[A-Za-z]:\\[^/:*?"<>|\p{Cc}]+\z') { $incomplete = $true; continue }
            $root = $path.Substring(0, 3)
            if (-not (Test-AuditLocalFixedDrive $root)) { $incomplete = $true; continue }
            $parts = @(($path.Substring(3).TrimEnd('\') -split '\\') | Where-Object { $_ })
            if (@($parts | Where-Object { $_ -match '[. ]$' }).Count) { $incomplete = $true; continue }
            try {
                # Ne traverser aucun point de réanalyse (jonction, lien, etc.) et ne jamais ouvrir le .lnk.
                $cursor = $root.TrimEnd('\')
                $canRead = $true
                foreach ($part in $parts) {
                    $cursor += '\' + $part
                    $directory = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop
                    if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $canRead = $false; break }
                }
                if (-not $canRead) { $incomplete = $true; continue }
                $item = Get-Item -LiteralPath ($cursor + '\TeamViewer BZ.lnk') -Force -ErrorAction Stop
                if (-not $item.PSIsContainer -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    Add-Check 'Configuration' $name 'OK' 'Fichier local TeamViewer BZ.lnk présent; cible non inspectée'
                    return
                }
                $incomplete = $true
            } catch {
                if ($_.Exception -isnot [System.Management.Automation.ItemNotFoundException]) { $incomplete = $true }
            }
        }
    } catch { $incomplete = $true }
    if ($incomplete) { Add-Check 'Configuration' $name 'A VERIFIER' 'Bureau non local, redirigé ou illisible; raccourci non vérifiable' }
    else { Add-Check 'Configuration' $name 'MANUEL' 'Nom exact TeamViewer BZ.lnk non détecté sur les Bureaux locaux; un autre nom reste possible' }
}
function Read-UserChoice([string]$label,[string]$path) {
    try {
        $id = [string](Get-ItemProperty -LiteralPath $path -ErrorAction Stop).ProgId
        if ($id -match '\A[A-Za-z0-9][A-Za-z0-9._-]{0,199}\z') {
            Add-Check 'Configuration' $label 'OK' "Choix explicite du profil lu (ProgID $id), pas une confirmation de conformité"
        } elseif (-not $id) { Add-Check 'Configuration' $label 'MANUEL' 'Aucun choix explicite dans le profil' }
        else { Add-Check 'Configuration' $label 'A VERIFIER' 'Identifiant du choix non interprétable' }
    } catch {
        if ($_.Exception -is [System.Management.Automation.ItemNotFoundException]) { Add-Check 'Configuration' $label 'MANUEL' 'Aucun choix explicite dans le profil; un réglage système peut s''appliquer' }
        else { Add-Check 'Configuration' $label 'A VERIFIER' 'Lecture impossible pour ce profil' }
    }
}

function Complete-ProcedureStep([string]$section,[string]$title,[string]$manual,[string]$note,[string]$extra) {
    $evidence = $script:StepEvidence
    $script:StepEvidence = $null
    $states = @($evidence | ForEach-Object { $_.Etat })
    $state = if ($states -contains 'ECHEC') { 'ECHEC' }
        elseif ($states -contains 'A VERIFIER') { 'A VERIFIER' }
        elseif ($manual -or $extra -or $states -contains 'MANUEL') { 'MANUEL' }
        elseif ($states.Count -gt 0 -and @($states | Where-Object { $_ -ne 'OK' }).Count -eq 0) { 'OK' }
        else { 'A VERIFIER' }
    $detail = @($evidence | ForEach-Object {
        $label = switch ($_.Etat) { 'ECHEC' {'ÉCHEC'} 'A VERIFIER' {'À VÉRIFIER'} default {$_} }
        '{0} [{1}] : {2}' -f $_.Nom, $label, $_.Detail
    })
    if ($manual) { $detail += "Validation manuelle requise : $manual" }
    if ($extra) { $detail += "Validation manuelle de la note requise : $extra" }
    elseif ($note) { $detail += $note }
    if (-not $detail.Count) { $detail = @('Contrôle indisponible') }
    Add-Check $section $title $state ($detail -join ' — ')
}
`;

function validateProcedure(options: WorkstationAuditOptions): AuditProcedureSection[] {
  const validText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !value.includes('\u0000');
  const sections = options.procedure?.sections;
  if (!validText(options.procedure?.name, 250) || !options.procedure?.name.trim() ||
      (options.procedure?.source !== undefined && !validText(options.procedure.source, 250)) ||
      !Array.isArray(sections) || sections.length > 30 ||
      !sections.every(section => section && validText(section.title, 250) && Array.isArray(section.steps) && section.steps.length <= 300 &&
        section.steps.every((step: AuditProcedureStep) => step && validText(step.id, 100) && validText(step.title, 250) &&
          validText(step.note, 4000) && (step.commentaire === undefined || validText(step.commentaire, 4000)) &&
          (step.etat === undefined || ['todo', 'fait', 'na'].includes(step.etat)))) ||
      sections.reduce((n, section) => n + section.steps.length, 0) > 300) {
    throw new Error('Données de procédure invalides ou trop volumineuses');
  }
  return sections;
}

function procedureScript(options: WorkstationAuditOptions, literals: Record<string, string>): string {
  const sections = validateProcedure(options);
  // Discover structural boundaries only in the fixed template. A client value may
  // legitimately contain a newline followed by a line resembling a block marker.
  const blocks = [...SCRIPT_TEMPLATE.matchAll(/^# --- (\d+)\. /gm)].map(match => ({number: Number(match[1]), start: match.index}));
  const manualStart = SCRIPT_TEMPLATE.indexOf('# --- Points manuels');
  const reportStart = SCRIPT_TEMPLATE.indexOf('# ============================ RAPPORT');
  const render = (fragment: string) => fragment.replace(/__CLIENT__|__PREFIX__|__ADMIN__|__KEYBOARDS__|__PRINTER__|__APPS__/g, key => literals[key]);
  const header = render(SCRIPT_TEMPLATE.slice(0, blocks[0].start)) + APP_PROBES + PROCEDURE_HELPERS;
  let checks = '';
  let applicable = 0;
  const mappedBlocks = new Set<number>();
  const coveredApps = new Set<string>();
  const technicalProbe = (number: number, index: number) => {
    const probe = render(SCRIPT_TEMPLATE.slice(blocks[index].start, blocks[index + 1]?.start ?? manualStart).replace(APP_PROBES, ''));
    const missing = number === 5 ? ["[string]::IsNullOrWhiteSpace($Config.AdminLocal)", 'Compte administrateur local', 'Compte administrateur du client non défini'] :
      number === 8 ? ["@($Config.Keyboards | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }).Count -eq 0", 'Clavier attendu', 'Aucun clavier configuré'] :
      number === 10 ? ["[string]::IsNullOrWhiteSpace($Config.PrinterName)", 'Imprimante du client', "Motif de l'imprimante du client non défini"] :
      number === 7 ? ["@($Config.Apps | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }).Count -eq 0", 'Applications configurées', 'Aucune application configurée'] : undefined;
    return missing ? `if (${missing[0]}) { Add-Check 'Contrôles techniques supplémentaires' ${psLiteral(missing[1])} 'A VERIFIER' ${psLiteral(missing[2])} } else {\n${probe}}\n` : probe;
  };
  for (const section of sections) {
    const included = section.steps.filter(step => step.etat !== 'na');
    applicable += included.length;
    if (!included.length) {
      // A dossier section whose steps are all N/A is outside the audit scope.
      if (section.steps.length === 0) checks += `Add-Check ${psLiteral(section.title)} 'Aucune étape définie' 'MANUEL' 'Section à valider manuellement'\n`;
      continue;
    }
    for (const step of included) {
      const candidate = Object.prototype.hasOwnProperty.call(STANDARD_PROBES, step.id) ? STANDARD_PROBES[step.id] : undefined;
      const unavailable = step.id === 'bz-1-4' && options.adminLocal.toLowerCase() !== 'bzinc' ? 'Le compte configuré ne désigne pas bzinc.' :
        step.id === 'bz-3-3' && !(options.keyboards.length === 1 && options.keyboards[0].toLowerCase() === 'fr-ca') ? 'Le clavier configuré ne désigne pas uniquement FR/CA.' :
        step.id === 'bz-2-7' && !options.printerName.trim() ? 'Le motif de la file du client n’est pas défini.' : '';
      const recognized = candidate?.title === step.title;
      const mapped = recognized && !unavailable ? candidate : undefined;
      const note = [step.note, step.commentaire || ''].filter(Boolean).join(' ; ');
      if (!mapped) {
        checks += `Add-Check ${psLiteral(section.title)} ${psLiteral(step.title)} 'MANUEL' ${psLiteral(['Validation manuelle requise', recognized && unavailable, note].filter(Boolean).join(' — '))}\n`;
        continue;
      }
      const block = mapped.block;
      for (const app of mapped.coversApps ?? []) coveredApps.add(app);
      checks += `# Contrôle standard ${step.id}\n$script:StepEvidence = New-Object System.Collections.ArrayList\n`;
      // A custom prefix still applies as a literal client prefix; it does not define a suffix.
      const maskDefined = block === 2 && options.computerPrefix.toLowerCase() === 'pc-' && (!step.note.trim() || step.note === mapped?.seedNote);
      const manual = block === 2 && !maskDefined ? 'Confirmer le format complet du nom auprès du client' :
        block === 10 && step.note === mapped.seedNote ? 'Confirmer la file du client et faire le test d’impression sur place au besoin.' : mapped.manual ?? '';
      const extra = [step.note === mapped?.seedNote ? '' : step.note, step.commentaire || ''].filter(s => s.trim()).join(' ; ');
      if (maskDefined) checks += '$script:StandardHostMask = $true\n';
      if (block !== undefined) {
        const index = blocks.findIndex(item => item.number === block);
        if (index < 0) throw new Error('Bloc de contrôle de procédure absent');
        mappedBlocks.add(block);
        checks += technicalProbe(block, index);
      }
      if (mapped.code) checks += mapped.code + '\n';
      if (maskDefined) checks += '$script:StandardHostMask = $false\n';
      checks += `Complete-ProcedureStep ${[section.title, step.title, manual, note, extra].map(psLiteral).join(' ')}\n`;
    }
  }
  if (!applicable) checks += "Add-Check 'Procédure' 'Aucune étape applicable' 'A VERIFIER' 'Aucune étape sélectionnée ne permet de valider le poste'\n";
  // Client settings are supplementary technical evidence, never validation of a procedure step.
  if (coveredApps.size) checks += `$script:CoveredApps = @(${psArray([...coveredApps])})\n`;
  for (const number of [2, 5, 7, 8, 10]) {
    if (mappedBlocks.has(number)) continue;
    const index = blocks.findIndex(item => item.number === number);
    if (index < 0) throw new Error('Bloc de contrôle client absent');
    checks += `# Contrôles techniques supplémentaires — ${number}\n$technicalBefore = $script:Resultats.Count\n`;
    checks += technicalProbe(number, index);
    checks += "foreach ($row in @($script:Resultats | Select-Object -Skip $technicalBefore)) { $row.Categorie = 'Contrôles techniques supplémentaires' }\n";
  }
  // No generic BZ checklist in procedure mode: each selected step already has its own report row.
  let report = '$Manuels = @()\n\n' + render(SCRIPT_TEMPLATE.slice(reportStart));
  report = report.replace("<div class='band'><div class='logo'>BZ</div>", "<div class='band'><div class='logo'>Audit</div>");
  report = report.replace('Client : $(HtmlEnc $Config.ClientName)<br>', 'Client : $(HtmlEnc $Config.ClientName)<br>Procédure : $(HtmlEnc $ProcedureName)<br>$(if ($ProcedureSource) { "Source : $(HtmlEnc $ProcedureSource)<br>" })');
  report = report.replace('Audit de montage de poste — BZ v1 · généré automatiquement', 'Audit de montage de poste · $(HtmlEnc $ProcedureName) · généré automatiquement');
  report = report.replace('<h2>Points à valider manuellement</h2><ul>$manuelLis</ul>', '');
  report = report.replace('<table><tr>', '<p>Une ligne est comptée une seule fois : échec démontré, sinon résultat technique à vérifier, sinon validation manuelle, sinon OK. Les résultats entre crochets concernent seulement les contrôles décrits; ils ne valident pas le reste de la ligne.</p><table><tr>');
  return header.replace('v1 — BZ.', 'procédure sélectionnée.') + `$ProcedureName = ${psLiteral(options.procedure!.name)}\n$ProcedureSource = ${psLiteral(options.procedure!.source || '')}\n\n` + checks + report;
}

/** Lanceur natif : pause externe même si PowerShell ne démarre pas ou ne peut parser le PS1.
 * Le nom est ASCII contrôlé ; le dossier %~dp0 peut contenir espaces, accents et apostrophes.
 * Aucun argument n'est transféré : les données client restent exclusivement dans le PS1.
 */
export function generateWorkstationAuditLauncher(scriptFileName = 'audit-poste.ps1'): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*\.ps1$/i.test(scriptFileName) || scriptFileName.length > 180) {
    throw new Error('Nom du fichier PS1 invalide pour le lanceur CMD');
  }
  return [
    '@echo off',
    'setlocal EnableExtensions DisableDelayedExpansion',
    'set "ERRORLEVEL="',
    `set "auditScript=%~dp0${scriptFileName}"`,
    'set "auditPowerShell=%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
    'set "auditExit=2"',
    'if not exist "%auditScript%" goto missingScript',
    'if not exist "%auditPowerShell%" goto missingPowerShell',
    '"%auditPowerShell%" -NoProfile -ExecutionPolicy Bypass -File "%auditScript%" -NoPause',
    'set "auditExit=%errorlevel%"',
    'echo.',
    'echo Code de sortie : %auditExit% ^(0=conforme, 1=audit non valide, 2=erreur technique^).',
    'goto finish',
    ':missingScript',
    'echo ERREUR : fichier PS1 introuvable. Garder le CMD et le PS1 ensemble, sans les renommer.',
    'goto finish',
    ':missingPowerShell',
    'echo ERREUR : Windows PowerShell introuvable ou indisponible.',
    ':finish',
    'echo Conserver le message ci-dessus pour le diagnostic.',
    'set /p "auditClose=Appuyez sur Entree pour fermer..." <CON',
    'endlocal & exit /b %auditExit%',
    '',
  ].join('\r\n');
}

export function generateWorkstationAuditScript(options: WorkstationAuditOptions = DEFAULT_WORKSTATION_AUDIT_OPTIONS): string {
  const literals: Record<string, string> = {
    __CLIENT__: psLiteral(options.clientName),
    __PREFIX__: psLiteral(options.computerPrefix),
    __ADMIN__: psLiteral(options.adminLocal),
    __KEYBOARDS__: psArray(options.keyboards),
    __PRINTER__: psLiteral(options.printerName),
    __APPS__: psArray(options.apps),
  };
  if (options.procedure !== undefined) return procedureScript(options, literals);
  return SCRIPT_TEMPLATE.replace(/__CLIENT__|__PREFIX__|__ADMIN__|__KEYBOARDS__|__PRINTER__|__APPS__/g, key => literals[key]);
}
