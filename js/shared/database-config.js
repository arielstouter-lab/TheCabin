export const APP_CONFIG = {
  supabaseUrl: "https://pmwzyazfjyrukmngeqtd.supabase.co",
  supabaseKey: "sb_publishable_82P8lp-pnjJ0i6TubJMdyw_sd4nsfL1"
};

export const TABLES = Object.freeze({
  LIST_ITEMS: 'list_items',
  LIST_SECTIONS: 'list_sections',
  RECIPES: 'list_recipes',
  PEOPLE: 'household_people',
  GROCERY_AISLES: 'list_grocery_aisles',
  GROCERY_ITEM_MEMORY: 'list_grocery_item_memory',
  CHORES: 'chore_items',
  CHORE_DISLIKES: 'chore_dislikes',
  CHORE_ASSIGNMENTS: 'chore_assignments',
  EVENTS: 'calendar_events',
  WEATHER_LOCATION: 'weather_location',
  CATEGORIES: 'financial_income_expense_categories',
  CREDIT_CARDS: 'financial_credit_cards',
  CARD_REWARDS: 'financial_credit_card_rewards',
  INCOME_TAX: 'financial_rental_income_tax',
  DEBTS: 'financial_debts',
  DEBT_SNAPSHOTS: 'financial_debt_snapshots',
  DEBT_MONTH_MONEY: 'financial_debt_month_money',
  DEBT_SETTINGS: 'financial_debt_settings',
  BUDGET_SNAPSHOTS: 'financial_budget_snapshots',
  CARD_USAGE: 'financial_card_usage',
  NOTES: 'household_notes',
  DIET_INGREDIENTS: 'diet_ingredients',
  DIET_MEALS: 'diet_meals',
  DIET_MEAL_INGREDIENTS: 'diet_meal_ingredients',
  DIET_SYMPTOMS: 'diet_symptoms',
  DIET_ITEM_MEMORY: 'diet_item_memory',
  DIET_SUPPLEMENTS: 'diet_supplements',
  DIET_ELIMINATIONS: 'diet_eliminations',
  DIET_SKIPPED_DAYS: 'diet_skipped_days'
});

export const RPC = Object.freeze({
  UPDATE_LIST_ITEM_ORDER: 'update_list_item_order',
  GET_EMAIL_FOR_USERNAME: 'get_email_for_username'
});

// Backward-compatibility bridge
if (typeof window !== 'undefined') {
  window.APP_CONFIG = APP_CONFIG;
  window.TABLES = TABLES;
  window.RPC = RPC;
}
