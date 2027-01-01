import type { Area, PalletLook, Speed } from '@warehoused/contracts';

export interface Product {
  id: string; name: string; category: string; look: PalletLook; area: Area; speed: Speed;
  /** Cases on a full pallet, consumer units in a case, and its weight. */
  cases: number; perCase: number; kg: number;
  shelfDays: number; allergens: string[]; odour: 'strong' | 'absorbs' | null;
}
type Row = [id: string, name: string, category: string, look: PalletLook, speed: Speed, cases: number, perCase: number, kg: number, shelfDays: number, allergens?: string, odour?: 'strong' | 'absorbs'];

const DRY: Row[] = [
  ['WTR-15', 'Spring Water 1.5 L', 'Water', 'blue', 'fast', 84, 6, 9.2, 540],
  ['COL-33', 'Cola 330 ml', 'Soft drinks', 'crate', 'fast', 108, 24, 8.4, 270],
  ['RIC-1K', 'Basmati Rice 1 kg', 'Rice and grains', 'white', 'fast', 80, 10, 10.3, 720],
  ['PAS-50', 'Penne Pasta 500 g', 'Pasta', 'carton', 'fast', 90, 20, 10.6, 900, 'gluten'],
  ['TOM-40', 'Chopped Tomatoes 400 g', 'Canned food', 'crate', 'fast', 96, 12, 5.9, 1080],
  ['CRI-SA', 'Salted Crisps 150 g', 'Snacks', 'carton', 'fast', 60, 18, 3.4, 120],
  ['OJU-1L', 'Orange Juice 1 L', 'Juice', 'carton', 'fast', 80, 12, 12.6, 300],
  ['SUG-1K', 'White Sugar 1 kg', 'Baking', 'white', 'fast', 90, 10, 10.2, 1080],
  ['LEM-15', 'Lemonade 1.5 L', 'Soft drinks', 'blue', 'medium', 84, 6, 9.4, 270],
  ['TON-20', 'Tonic Water 200 ml', 'Soft drinks', 'crate', 'medium', 100, 24, 6.8, 365],
  ['FLR-15', 'Wheat Flour 1.5 kg', 'Baking', 'white', 'medium', 64, 10, 15.3, 300, 'gluten', 'absorbs'],
  ['OIL-1L', 'Sunflower Oil 1 L', 'Cooking oil', 'carton', 'medium', 60, 12, 11.5, 540],
  ['OLV-50', 'Olive Oil 500 ml', 'Cooking oil', 'crate', 'medium', 70, 12, 10.1, 540],
  ['COF-25', 'Ground Coffee 250 g', 'Coffee and tea', 'carton', 'medium', 110, 12, 3.3, 420, '', 'strong'],
  ['TEA-80', 'Black Tea 80 Bags', 'Coffee and tea', 'carton', 'medium', 120, 12, 3.1, 720, '', 'absorbs'],
  ['BEA-42', 'Baked Beans 420 g', 'Canned food', 'crate', 'medium', 96, 12, 5.8, 900],
  ['TUN-16', 'Tuna in Oil 160 g', 'Canned food', 'crate', 'medium', 130, 24, 5.1, 1080, 'fish'],
  ['SWC-34', 'Sweetcorn 340 g', 'Canned food', 'crate', 'medium', 100, 12, 5.2, 1080],
  ['CER-50', 'Corn Flakes 500 g', 'Breakfast', 'carton', 'medium', 48, 12, 7.1, 300, 'gluten', 'absorbs'],
  ['OAT-1K', 'Porridge Oats 1 kg', 'Breakfast', 'white', 'medium', 72, 10, 10.4, 365, 'gluten'],
  ['BIS-DG', 'Digestive Biscuits 400 g', 'Snacks', 'carton', 'medium', 90, 15, 6.4, 240, 'gluten,milk'],
  ['CHO-10', 'Milk Chocolate 100 g', 'Snacks', 'carton', 'medium', 120, 24, 2.7, 300, 'milk,nuts', 'absorbs'],
  ['ENR-25', 'Energy Drink 250 ml', 'Soft drinks', 'blue', 'medium', 110, 24, 6.6, 365],
  ['NUT-20', 'Roasted Peanuts 200 g', 'Snacks', 'carton', 'slow', 100, 16, 3.5, 240, 'nuts'],
  ['PNB-34', 'Peanut Butter 340 g', 'Spreads', 'crate', 'slow', 110, 12, 6.1, 365, 'nuts'],
  ['HON-50', 'Clear Honey 500 g', 'Spreads', 'crate', 'slow', 90, 8, 6.2, 900],
  ['CUR-10', 'Curry Powder 100 g', 'Spices', 'carton', 'slow', 140, 20, 2.6, 720, '', 'strong'],
  ['SOY-50', 'Soy Sauce 500 ml', 'Sauces', 'crate', 'slow', 80, 12, 9.1, 720, 'soy,gluten'],
  ['VIN-50', 'Malt Vinegar 500 ml', 'Sauces', 'crate', 'slow', 80, 12, 9.0, 1080, '', 'strong'],
  ['OIL-20', 'Frying Oil 20 L', 'Cooking oil', 'drum', 'slow', 36, 1, 18.6, 540],
];
const CHILLED: Row[] = [
  ['MLK-1L', 'Fresh Milk 1 L', 'Milk', 'white', 'fast', 60, 12, 12.5, 14, 'milk'],
  ['YOG-50', 'Natural Yoghurt 500 g', 'Yoghurt', 'white', 'fast', 100, 12, 6.4, 28, 'milk'],
  ['BUT-25', 'Salted Butter 250 g', 'Butter', 'carton', 'fast', 90, 40, 10.3, 90, 'milk', 'absorbs'],
  ['EGG-12', 'Free-range Eggs 12-pack', 'Eggs', 'crate', 'fast', 48, 15, 11.6, 28, 'eggs'],
  ['CHE-40', 'Mature Cheddar 400 g', 'Cheese', 'carton', 'fast', 90, 20, 8.5, 120, 'milk'],
  ['JUF-1L', 'Fresh Apple Juice 1 L', 'Fresh juice', 'blue', 'fast', 64, 12, 12.7, 30],
  ['MLK-2S', 'Semi-skimmed Milk 2 L', 'Milk', 'white', 'medium', 56, 6, 12.6, 14, 'milk'],
  ['YOG-ST', 'Strawberry Yoghurt 4-pack', 'Yoghurt', 'blue', 'medium', 110, 12, 6.1, 28, 'milk'],
  ['MOZ-12', 'Mozzarella 125 g', 'Cheese', 'white', 'medium', 110, 20, 5.2, 35, 'milk'],
  ['CRM-30', 'Double Cream 300 ml', 'Cream', 'white', 'medium', 100, 12, 4.1, 21, 'milk'],
  ['HUM-20', 'Hummus 200 g', 'Dips', 'carton', 'medium', 110, 12, 2.9, 30, 'sesame'],
  ['HAM-15', 'Cooked Ham 150 g', 'Cooked meat', 'carton', 'medium', 120, 20, 3.5, 35],
  ['SAL-BG', 'Salad Bowl 250 g', 'Salad', 'crate', 'medium', 64, 10, 3.0, 10],
  ['SMO-25', 'Berry Smoothie 250 ml', 'Fresh juice', 'blue', 'medium', 110, 12, 3.5, 30],
  ['BRI-20', 'Ripe Brie 200 g', 'Cheese', 'carton', 'slow', 90, 12, 2.9, 45, 'milk', 'strong'],
  ['SMK-10', 'Smoked Salmon 100 g', 'Fish', 'blue', 'slow', 120, 20, 2.5, 30, 'fish', 'strong'],
  ['TOF-40', 'Firm Tofu 400 g', 'Plant-based', 'white', 'slow', 80, 12, 5.6, 45, 'soy'],
  ['PES-19', 'Basil Pesto 190 g', 'Sauces', 'crate', 'slow', 100, 12, 3.9, 60, 'milk,nuts'],
];
const FROZEN: Row[] = [
  ['PEA-1K', 'Garden Peas 1 kg', 'Vegetables', 'white', 'fast', 72, 10, 10.4, 720],
  ['CHP-15', 'Oven Chips 1.5 kg', 'Potato', 'carton', 'fast', 56, 8, 12.5, 540],
  ['PIZ-MG', 'Pizza Margherita 330 g', 'Pizza', 'carton', 'fast', 70, 12, 4.6, 365, 'gluten,milk'],
  ['ICE-VA', 'Vanilla Ice Cream 1 L', 'Ice cream', 'white', 'fast', 80, 8, 4.9, 540, 'milk'],
  ['FSH-FG', 'Fish Fingers 400 g', 'Fish', 'blue', 'medium', 90, 12, 5.3, 450, 'fish,gluten'],
  ['CHN-NG', 'Chicken Nuggets 500 g', 'Poultry', 'carton', 'medium', 80, 12, 6.5, 365, 'gluten'],
  ['BER-MX', 'Mixed Berries 500 g', 'Fruit', 'blue', 'medium', 90, 12, 6.3, 720],
  ['BRD-BG', 'Part-baked Baguettes', 'Bread', 'carton', 'medium', 40, 20, 5.8, 270, 'gluten'],
  ['SPI-60', 'Leaf Spinach 600 g', 'Vegetables', 'white', 'medium', 80, 10, 6.3, 720],
  ['COD-50', 'Cod Fillets 500 g', 'Fish', 'blue', 'slow', 90, 10, 5.4, 450, 'fish'],
  ['PRW-25', 'Peeled Prawns 250 g', 'Fish', 'blue', 'slow', 110, 16, 4.4, 540, 'crustaceans'],
  ['LAS-80', 'Beef Lasagne 800 g', 'Ready meals', 'crate', 'slow', 60, 8, 6.9, 365, 'gluten,milk'],
];
const of = (area: Area, rows: Row[]) => rows.map(([id, name, category, look, speed, cases, perCase, kg, shelfDays, allergens, odour]): Product => ({ id, name, category, look, area, speed, cases, perCase, kg, shelfDays, allergens: allergens ? allergens.split(',') : [], odour: odour ?? null }));
/** What the demo warehouse sells. */
export const PRODUCTS = [...of('dry', DRY), ...of('cooler', CHILLED), ...of('frozen', FROZEN)];
