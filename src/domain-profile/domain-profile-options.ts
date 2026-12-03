/** Shared option lists for DomainProfile mockup fields (Zod + UI). */

export const CEPAGES_OPTIONS = [
  'Chardonnay',
  'Chenin Blanc',
  'Colombard',
  'Gros Manseng',
  'Muscat',
  'Folle Blanche',
  'Sauvignon Gris',
  'Petit Manseng',
  'Sauvignon Blanc',
  'Viognier',
  'Cabernet Franc',
  'Cinsault',
  'Gamay Noir',
  'Grenache Noir',
  'Malbec',
  'Melon Blanc',
  'Merlot',
  'Mourvèdre',
  'Pinot Noir',
  'Syrah',
  'Cabernet-Sauvignon',
  'Marselan',
] as const;

export const COULEURS_OPTIONS = ['Rouge', 'Blanc', 'Rosé'] as const;

export const LANGUAGES_OPTIONS = [
  'English',
  'Francais',
  'Deutsch',
  'Italiano',
  'Russe',
] as const;

export const INFORMATIONS_PRATIQUES_OPTIONS = [
  'Accessible aux fauteuils roulants',
  'Aire de pique-nique',
  'Adapté aux enfants',
  'Animaux de compagnie autorisés',
  'Aire de camping-car',
  'Wi-Fi disponible',
  'Climatisé',
  'Espace exterieur',
  'Parking gratuit',
  'Parking à vélos',
  'Table à langer',
  'Toilettes',
  'Restaurant sur place',
  'Options sans alcool',
] as const;

export const CLASSIFICATIONS_OPTIONS = [
  'Bio',
  'HVE',
  'Terra Vitis',
  'Biodyvin',
  'Biodynamic - Demeter',
  'Vigneron independant',
] as const;

export const OPENING_DAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export type CepageOption = (typeof CEPAGES_OPTIONS)[number];
export type CouleurOption = (typeof COULEURS_OPTIONS)[number];
export type LanguageOption = (typeof LANGUAGES_OPTIONS)[number];
export type InformationPratiqueOption = (typeof INFORMATIONS_PRATIQUES_OPTIONS)[number];
export type ClassificationOption = (typeof CLASSIFICATIONS_OPTIONS)[number];
