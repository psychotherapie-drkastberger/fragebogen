// Öffentliche Einstellungen des Fragebogenformulars. Enthält keine Patientendaten.
window.FB_CONFIG = {
  praxisMail: "praxis@psychotherapie-drkastberger.at",
  praxisName: "Birgit Kastberger",
  praxisWhatsApp: "4368181671141",
  // Ab dieser Länge (Zeichen des verschlüsselten Textes) wird auf mehrere QR-Codes aufgeteilt
  qrTeilLaenge: 1000,
  // Mehr Teile als hier passen nicht gut auf eine Karte: dann zusätzlich Briefdatei
  qrMaxTeile: 3,
  // Sekunden pro Item für die Zeitschätzung auf der Startseite
  sekundenProItem: 10,
  // Amtliche Übersicht der PDF-Signaturdienste (ID Austria) und kostenloser Dienst des E-Government-Innovationszentrums
  idAustria: "https://pdf.egiz.gv.at/",
  idAustriaInfo: "https://www.oesterreich.gv.at/landingpages/pdf_signatur_services"
};
