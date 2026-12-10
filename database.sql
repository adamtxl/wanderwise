-- USER is a reserved keyword with Postgres
-- You must use double quotes in every query that user is in:
-- ex. SELECT * FROM "user";
-- Otherwise you will have errors!
CREATE TABLE "user" (
    id integer DEFAULT nextval('users_user_id_seq'::regclass) PRIMARY KEY,
    username character varying(255) NOT NULL UNIQUE,
    password character varying(255) NOT NULL,
    first_name character varying(255),
    last_name character varying(255),
    date_created timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    email character varying(254),
    admin boolean NOT NULL DEFAULT false,
    -- migrations/004_user_email_profile.sql
    email_verified_at timestamp with time zone,
    CONSTRAINT user_email_normalized
        CHECK (email IS NULL OR (email = lower(btrim(email)) AND email <> '')),
    CONSTRAINT user_email_verified_requires_email
        CHECK (email_verified_at IS NULL OR email IS NOT NULL)
);
CREATE TABLE trips (
    trip_id SERIAL PRIMARY KEY,
    user_id integer REFERENCES "user"(id),
    trip_name character varying(255) NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    locales text,
    map_locations text,
    date_created timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    collaborator integer REFERENCES "user"(id)
);

CREATE TABLE itinerary (
    itinerary_id SERIAL PRIMARY KEY,
    trip_id integer REFERENCES trips(trip_id) ON DELETE CASCADE,
    activity text NOT NULL,
    location character varying(255),
    day date,
    notes text,
    longitude numeric(10,6),
    latitude numeric(10,6),
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE packinglist (
    packinglist_id integer DEFAULT nextval('packinglist_item_id_seq'::regclass) PRIMARY KEY,
    item_name character varying(255),
    quantity integer DEFAULT 1,
    packed boolean DEFAULT false,
    day date,
    item_id integer REFERENCES items(item_id) ON DELETE CASCADE ON UPDATE CASCADE,
    trip_id integer REFERENCES trips(trip_id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE items (
    item_id SERIAL PRIMARY KEY,
    item_name character varying(255) NOT NULL,
    category character varying(50) DEFAULT 'summer'::character varying,
    user_id integer REFERENCES "user"(id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE collaborators (
  id SERIAL PRIMARY KEY,
  trip_id INT NOT NULL,
  user_id INT NOT NULL,
  role VARCHAR(50) DEFAULT 'viewer',
  FOREIGN KEY (trip_id) REFERENCES "trips"(trip_id),
  FOREIGN KEY (user_id) REFERENCES "user"(id)
);

-- One membership per user per trip (see migrations/003_collaborators_unique.sql).
CREATE UNIQUE INDEX collaborators_trip_id_user_id_key ON collaborators (trip_id, user_id);


CREATE TABLE trip_categories (
    category_id SERIAL PRIMARY KEY,
    category_name VARCHAR(255) NOT NULL
);

ALTER TABLE trips ADD COLUMN category_id INTEGER REFERENCES trip_categories(category_id);

INSERT INTO trip_categories (category_name)
VALUES
    ('Beach'),
    ('Mountains'),
    ('Cityscape'),
    ('Road Trip/Highway'),
    ('Desert'),
    ('Forest'),
    ('Countryside/Farmland'),
    ('Tropical Island'),
    ('Winter Wonderland'),
    ('Historical/Landmarks'),
    ('Theme Parks');


    CREATE TABLE checklist (
    checklist_id SERIAL PRIMARY KEY,
    trip_id INTEGER REFERENCES trips(trip_id) ON DELETE CASCADE,
    item_name VARCHAR(255) NOT NULL,
    completed BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE itinerary_map_items (
    itinerary_id INTEGER REFERENCES itinerary(itinerary_id) ON DELETE CASCADE,
    map_item_id INTEGER REFERENCES map_items(id) ON DELETE CASCADE,
    PRIMARY KEY (itinerary_id, map_item_id)
);

-- migrations/001_ai_usage.sql
CREATE TABLE IF NOT EXISTS ai_usage (
  user_id       INTEGER NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  usage_date    DATE    NOT NULL DEFAULT CURRENT_DATE,
  call_count    INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, usage_date)
);

-- migrations/004_user_email_profile.sql
-- The username UNIQUE above is named user_username_key by default; the API
-- maps 23505 on it to USERNAME_TAKEN.
CREATE UNIQUE INDEX user_email_lower_unique
  ON "user" (lower(email))
  WHERE email IS NOT NULL;

CREATE OR REPLACE FUNCTION user_email_change_clears_verification()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    NEW.email_verified_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER user_email_change_clears_verification
  BEFORE UPDATE ON "user"
  FOR EACH ROW
  EXECUTE FUNCTION user_email_change_clears_verification();